/**
 * The canonical transcript view.
 *
 * Paints `TranscriptRecord`s from the canonical session stream by the
 * docs/branding.md § 7 hierarchy, most prominent first:
 *
 *   1. the pending gate (a question for the user) — DOCKED above the composer
 *      by `QuestionDock` (§F1), not drawn here; the gate is read only by the
 *      working line;
 *   2. assistant prose at reading weight, no paper;
 *   3. one dense ledger row per tool action (`ToolRow`), running state on the
 *      row itself, never a spinner beside it — the one animated indicator is
 *      the aggregate `WorkingLine` at the foot;
 *   4. tool output behind the line's own disclosure;
 *   5. reasoning hidden (the canonical stream carries none as prose; a
 *      `thinking` record would go through `AgentReasoning`).
 *
 * Performance contract, because this is the surface that repaints per token:
 *
 * - Every row is a `memo` component keyed by the backend record id, and the
 *   reducer returns the SAME record object when nothing changed, so a delta
 *   to one assistant record re-renders exactly that row.
 * - Long transcripts are windowed: only the newest `WINDOW` rows mount, and
 *   scrolling up widens the window one step per deliberate act under the
 *   paging policy below, and the scroll container's own overflow anchor
 *   (top-down `flex-col`) keeps the reader's rows where they were.
 * - `performance.mark("lop:transcript:render")` per commit lets the numbers
 *   be read from the browser rather than asserted.
 *
 * Both kinds of growth — widening the local window and fetching the next
 * durable page — are driven by `use-scroll-paging`, which owns the one rule
 * this file previously got wrong in two different ways. The window widened
 * from a raw `scroll` listener, once per EVENT, so a fling widened it dozens
 * of times; the durable page did not happen at all without a click. Both are
 * now one coalesced demand with a settle debounce, a latch, and a held anchor.
 * The policy is pure and tested in `scripts/transcript-paging.test.mjs`; the
 * reasoning lives in `scroll-paging.ts`.
 *
 * Autoscroll is never taken from the reader: the pager follows the newest
 * content only for a reader it has pinned at the bottom, and any step up
 * releases that pin; the composer's "New activity" affordance covers the rest.
 * Scroll paging inherits that rule rather than restating it — a reader
 * following the tail neither loads a page nor has their offset corrected.
 */
import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";

import {
	AidaWakeStatus,
	type AidaWakeStatusProps,
} from "@features/aida/aida-wake-status";
import {
	ComputerPermissionHandoffCard,
	extractComputerPermissionHandoff,
} from "@features/computer/components/computer-permission-handoff-card";
import {
	FlagLine,
	FlagLinesProvider,
	useFlaggedItem,
} from "@features/notifications/components/flag-line";
import { useNotificationReveal } from "@features/notifications/drawer-tab-store";
import {
	NO_PROVIDER_NOTICE,
	useConnectProviderStore,
} from "@features/providers/connect-provider-store";
import { useProviderStatus } from "@features/providers/use-provider-status";
import type { AvatarMark } from "@shared/agent-avatar/avatar-presence";
import { desktopResult } from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { postLocationCancel } from "@shared/api/local-operator/location-api";
import { SpeechGateScope } from "@shared/components/common/speak-control";
import { TextSelectionControls } from "@shared/components/common/text-selection-controls";
import { Button } from "@shared/components/ui";
import { Disclosure } from "@shared/components/ui/disclosure";
import { usePassiveDesktopFeature } from "@shared/hooks/display-density";
import {
	pinScrollerToTail,
	releaseTailPin,
} from "@shared/hooks/scroll-to-tail";
import { useCompletionView } from "@shared/hooks/use-completion-view";
import {
	useServerOffline,
	useServerUpdating,
} from "@shared/hooks/use-connectivity-status";
import {
	formatDateTime,
	formatList,
	formatRelativeTime,
	formatTime,
	t,
} from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { scrollRegionToTop } from "@shared/lib/scroll";
import { cn } from "@shared/lib/utils";
import {
	remoteOwnedId,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { paintMissReason, readPaint } from "@shared/store/paint-cache";
import {
	PINNED_SCROLL,
	type PaintedScroll,
	retainedSentPrompt,
	writePaintScroll,
} from "@shared/store/paint-cache";
import {
	type InternalEpisodeIdentitySnapshot,
	captureInternalEpisodeIdentity,
	expandedRunsOf,
	forgetTurnCollapseOpen,
	retainInternalEpisodeKeys,
	writeRunExpanded,
} from "@shared/store/turn-collapse-open";
import {
	watchedRunOf,
	writeWatchedRun,
} from "@shared/store/turn-collapse-watched";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import { formatCalendarDateTime } from "@shared/utils/date-utils";
import { showErrorToast, showInfoToast } from "@shared/utils/toast-manager";
import { Clock, GitFork, MessageCircleQuestion } from "lucide-react";
import {
	type FC,
	type FocusEvent,
	type KeyboardEvent,
	type MouseEvent,
	type PointerEvent,
	type ReactNode,
	type RefObject,
	memo,
	useCallback,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	type CanonicalFrontendState,
	type PendingDesktopGate,
	epochMsFromSeconds,
} from "../../../../../shared/desktop-session-contract";
import type { SessionFailureNotice } from "../../../../../shared/desktop-stream-notice";
import { splitSpokenSummary } from "../../voice/spoken-summary";
import {
	SpokenReplyNote,
	SpokenSummaryBlock,
} from "../../voice/spoken-summary-block";
import { useVoiceStore } from "../../voice/voice-store";
import { parseAgentAvatarSize, turnMarkHeight } from "../agent-avatar-size";
import {
	askPaintableAnswers,
	askResponseSummary,
	askTimeoutSummary,
} from "../ask-queue";
import { CHAT_COLUMN_CONTAINER, CHAT_MEASURE } from "../chat-measure";
import { chatRegionLabel } from "../chat-regions";
import { AskQuestionMarkdown } from "../components/asks/ask-question-markdown";
import {
	ChecklistContext,
	type ChecklistState,
	createChecklist,
} from "../components/checklist";
import {
	MarkdownRenderer,
	type MarkdownStyleProps,
	StreamingMarkdown,
} from "../components/markdown-renderer";
import type { ImagePathActions } from "../components/message-item/image-attachment";
import { MessageAvatar } from "../components/message-item/message-avatar";
import { MessageContainer } from "../components/message-item/message-container";
import { TurnTimestamp } from "../components/message-item/turn-timestamp";
import { QuoteChip } from "../components/quote-chip";
import { ReplyPreview } from "../components/reply-preview";
import {
	UndeliveredLineView,
	undeliveredSentence,
	useSendRecoveryAction,
} from "../components/send-recovery-action";
import { skillBlockNames } from "../components/skill-invocation";
import { DiffBlock, TraceLine } from "../components/trace";
import { BridgeCardBodySection } from "../components/trace/bridge-card-body";
import { bridgeReceiptOf } from "../components/trace/bridge-receipt-model";
import {
	type BridgeLabelResolver,
	type BridgeRowView,
	bridgeRowView as composeBridgeRowView,
} from "../components/trace/bridge-row-model";
import { CalmReceiptDisclosure } from "../components/trace/calm-receipt-disclosure";
import {
	OPERATOR_ACTOR,
	hubIdentity,
	hubSenderName,
	isInternalReceipt,
	jobResultSenderLabel,
	peerHasDetail,
	peerIdentityLine,
	peerName,
	wakePromptBody,
	wakeReceiptHeadline,
} from "../components/trace/receipt-row-model";
import {
	BridgeDetail as BridgeDetailPane,
	DETAIL_SECTION_MAX,
	ToolDetail,
} from "../components/trace/tool-detail";
import { hasDetail } from "../components/trace/tool-detail-model";
import { buildToolGroupHeader } from "../components/trace/tool-group-header-model";
import { ToolRow as ToolLedgerRow } from "../components/trace/tool-row";
import {
	type SendDeliveryState,
	deliveryNote,
	deliveryRowOutcome,
	fileTarget,
	formatBytes,
	formatDuration,
	isArchiveOnlyDiffRow,
	isBareToolName,
	isDiffBodyRow,
	isFailedResult,
	isFileTool,
	outputFallbackLine,
	summaryFromArgs,
	toolOp,
} from "../components/trace/tool-row-model";
import { TurnSummary } from "../components/trace/turn-summary";
import {
	WorkingLine,
	type WorkingLineProps,
} from "../components/trace/working-line";
import { focusComposer } from "../composer-field";
import {
	MISSING_SESSION_NOTICE_ID,
	missingSessionNotice,
} from "../missing-session-notice";
import {
	type PanePaintTrace,
	afterNextPaint,
	createPanePaintTrace,
	openTrace,
	tracePanePaint,
} from "../open-trace";
import {
	type FailureCause,
	keepsSendAgain,
	recoveryForFailure,
	sendBlockFor,
} from "../send-recovery";
import {
	DEFAULT_TRANSCRIPT_DISPLAY_MODE,
	type TranscriptDisplayMode,
	parseTranscriptDisplayMode,
} from "../transcript-display-mode";
import { undeliveredSuppressedForUpdate } from "../update-notice";
import { CanvasPaneProvider } from "../utils/canvas-pane";
import { copyTarget } from "../utils/link-open";
import { openPathInCanvas } from "../utils/open-in-canvas";
import {
	extractInlineQuotes,
	parseReplies,
	quoteSnippet,
} from "../utils/reply-utils";
import { BackdropAction } from "./backdrop-action";
import { backgroundProposal } from "./backdrop-proposal";
import { CanonicalAudio } from "./canonical-audio";
import { CanonicalImage } from "./canonical-image";
import { CheckpointRail, type CheckpointRailProps } from "./checkpoint-rail";
import { clippedRowBody } from "./clipped-row";
import { ConversationLoadingIndicator } from "./conversation-loading-indicator";
import { visibleRecords } from "./cross-session-visibility";
import {
	isTracedSwitchMount,
	useDeferredTranscriptMount,
} from "./deferred-transcript-mount";
import { isRecordReachable } from "./failed-row-jump";
import { FoldMedia } from "./fold-media";
import { type FoldIdentity, foldIdentityFor } from "./fold-open";
import { ImageGenCard } from "./image-gen-card";
import {
	imageGenCardMountActions,
	imageGenCardView,
	isImageGenTool,
	isSoundGenTool,
} from "./image-gen-card-model";
import {
	type InlineAsk,
	type InlineAskCard,
	type InlineAskLayout,
	type InlineAskReveal,
	type SentAsk,
	inlineAskQuestions,
	projectInlineAsks,
} from "./inline-asks";
import { InlineReplyNavigation } from "./inline-reply-navigation";
import type { TodoSpan } from "./inline-todo-model";
import {
	InlineTodoList,
	type InlineTodos,
	LiveTodoFoot,
	TodoProgress,
	useInlineTodos,
} from "./inline-todos";
import {
	type ComposeInlineReply,
	InlineUiProvider,
	inlineCardSlot,
} from "./inline-ui-context";
import { InlineUiHost } from "./inline-ui-host";
import {
	heldArrivalDeadline,
	heldArrivalDue,
	heldArrivalIds,
} from "./journal-order";
import { LinkToolkit } from "./link-toolkit";
import type { LoadOlderOutcome } from "./load-older";
import {
	MediaJobSettlementsContext,
	jobResultStatus,
	mediaJobSettlementsOf,
} from "./media-job-model";
import { attachedImageLabel, imageLabel, soundLabel } from "./media-label";
import { jobResultMentionsOutput } from "./mentioned-files";
import { ACTION_ROW_REVEAL_CLASSES, forkEntryId } from "./message-actions";
import { AnswerActionRow } from "./message-actions-row";
import { isMusicGenTool } from "./music-gen-tool";
import {
	ConnectedMusicGeneratingCard,
	useMusicGeneratingView,
} from "./music-generating-card";
import { MusicResult } from "./music-result";
import { noticeText } from "./notice-copy";
import {
	OLDER_HISTORY_HINT_ID,
	OlderHistorySlot,
	OlderHistorySlotReserve,
} from "./older-history-slot";
import type { OpenFrameFacts } from "./open-frame";
import { paintKeepsTopAnchor } from "./paint-top-anchor";
import { PlacesCard } from "./places-card";
import { isPlacesTool } from "./places-card-model";
import {
	type ProviderFailureDetails,
	canSwitchModelOnNotice,
	providerErrorGuidance,
	providerFailureClass,
	radientOutOfCredits,
	radientOutOfCreditsWording,
} from "./provider-error-guidance";
import {
	ProviderActions,
	type ProviderRecovery,
	ProviderRecoveryContext,
} from "./provider-recovery";
import { isQuotable } from "./quote-model";
import {
	QuoteToolkit,
	type SideConversationSelectionTarget,
} from "./quote-toolkit";
import { RadientCreditsGuidance } from "./radient-credits-guidance";
import {
	type ResponseStamp,
	createResponseStampSelector,
	responseStampTime,
} from "./response-stamps";
import { ensureReachable, jumpToEntry } from "./reveal-record";
import { SETTLE_MS } from "./scroll-paging";
import { SentFileCard } from "./sent-file-card";
import { displayTextOf, editTextOf } from "./skill-row";
import { SupplementRow } from "./supplement-row";
import { THREAD_SEARCH_JUMP_MISS_COPY } from "./thread-search-model";
import { ThreadSearchOverlay } from "./thread-search-overlay";
import { ToolFileCanvas, useToolFileCanvas } from "./tool-file-canvas";
import {
	type TurnFoot,
	foldImages,
	turnFeet,
	workedSecondsOf,
} from "./trace-fold-model";
import {
	copyMarkdownForRecord,
	copyTextForRecord,
	transcriptRowActions,
} from "./transcript-copy";
import {
	TranscriptCopyMenu,
	type TranscriptCopyPayload,
} from "./transcript-copy-menu";
import {
	type EntryDescriptor,
	candidateSlots,
	entrySlotSignature,
	estimateEntryHeight,
} from "./transcript-dom-window";
import { type SlotExtent, TranscriptEntrySlot } from "./transcript-entry-slot";
import {
	TRANSCRIPT_DRAG_SLOP_PX,
	clickTargetIsControl,
	modalIsOpen,
	transcriptClickVerdict,
	wheelWithinGuard,
} from "./transcript-focus";
import { shareInFlight } from "./transcript-loader";
import {
	type CanonicalTranscriptStatus,
	canonicalTranscriptTerminal,
	transcriptPaneCollapses,
	transcriptPaneHoldsPlaceholder,
} from "./transcript-pane";
import {
	type ProviderLimitEvidence,
	type TranscriptImage,
	type TranscriptRecord,
	type TranscriptState,
	isDefiniteProviderLimitEvidence,
	isInterruptedFault,
	isPictureRef,
	streamDiagnostics,
	withRecoveredOutcome,
} from "./transcript-reducer";
import {
	type TranscriptRows,
	projectTranscriptRows,
	topRunOf,
} from "./transcript-row-projection";
import {
	GAP,
	type Row,
	agentTurnHeads,
	paintsSomething,
	runsOf,
	slotCarriesTurnHead,
	splitFirstLine,
} from "./transcript-rows";
import type { ScrollLayoutCoordinator } from "./transcript-scroll-layout";
import {
	TranscriptViewState,
	TranscriptViewStateContext,
	useTranscriptViewBoolean,
} from "./transcript-view-state";
import { transferNoticeText } from "./transfer-notice-model";
import { turnAnswerMarkClass } from "./turn-answer-rail";
import {
	ALIGN_WALK_MAX_PAGES,
	type CollapsePlan,
	type CollapsedSpanRef,
	type RunCollapsePlan,
	type SegmentPlan,
	WIDEN_MAX_STEPS,
	WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
	alignWalkDecision,
	alignWalkRunKeyConfirmed,
	alignWalkStateFor,
	collapsePlan,
	collapsePlanInputKey,
	collapseRowsKey,
	initialAlignWalkState,
	olderRowsThanWindow,
	paintedRows,
	runIsCondensed,
	snapWindowToRunBoundary,
	trimSegmentReplacedRow,
	trimSegmentRows,
	widenTarget,
} from "./turn-collapse-model";
import { isFinalResponse, isQuietTurnCall } from "./turn-segments";
import {
	type ActiveCueRow,
	useActiveCheckpoint,
} from "./use-active-checkpoint";
import type { AttachmentScope } from "./use-attachment-url";
import { useBridgeConversationNames } from "./use-bridge-conversation-names";
import { useCheckpoints } from "./use-checkpoints";
import { useCrossSessionVisibility } from "./use-cross-session-hidden";
import { useLinkSubject } from "./use-link-subject";
import { useScrollPaging } from "./use-scroll-paging";
import {
	STALE_INDICATOR_DELAY_MS,
	useStaleIndicatorHold,
} from "./use-stale-indicator-hold";
import {
	TRANSCRIPT_DOM_WINDOW_MIN_SLOTS,
	type TranscriptMountAdapter,
	transcriptDomWindowEnabled,
	transcriptDomWindowForced,
	useTranscriptDomWindow,
} from "./use-transcript-dom-window";
import { useTurnAnswerRail } from "./use-turn-answer-rail";
import { materialiseUserAttachment } from "./use-user-attachments";
import {
	type AttachmentRefusals,
	NO_REFUSALS,
	canMaterialiseAttachment,
	refusalVerdict,
} from "./user-attachments";
import {
	USER_TURN_CLAMP_PX,
	observeUserTurnClamp,
	overflowsUserTurnClamp,
} from "./user-turn-clamp";
import { VideoResult } from "./video-job-card";
import { workingActivityHeading } from "./working-line-copy";
import {
	type WorkingLineState,
	deriveWorkingLine,
	ownerInFlight,
	workingLineInputFor,
} from "./working-line-model";

/*
 * The user bubble takes no measure class any more.
 *
 * Its prose used to be centre-constrained at 62ch inside a card that a reply
 * quote or a wide attachment had widened — the operator report of 2026-09-16.
 * The card's own width is the measure now, so there is nothing to opt into;
 * `markdown.css`'s measure comment carries the report and the numbers, and the
 * rule that also keeps a cap off the agent's answer.
 */

const WINDOW = 60;
const WINDOW_STEP = 60;
/**
 * THE SEEDED-SWITCH FIRST-COMMIT ROW BUDGET (perf/switch-row-budget).
 *
 * WHY. A prewarmed replay mounts its pane with the snapshot already in hand
 * (`useDeferredTranscriptMount` mounts the real transcript in the click
 * commit), so `CanonicalTranscriptPane` used to commit the whole snap-expanded
 * window - up to `PAINT_CACHE_MAX_ROWS` (200) rows - inside the click task:
 * measured on the operator's logs as 74 ms median click->routed, 45% of the
 * 170.9 ms click->painted. The click commit now mounts only the newest
 * `SWITCH_FIRST_PAINT_ROWS` rows - roughly a viewport plus the screen above it,
 * the rows the reader actually reads first - and the rest of the cached window
 * is appended after the first paint, above the read anchor, with the same
 * rows in the same order once settled.
 *
 * The budget never drops the rows between a saved reading place and the tail:
 * a scrolled-up return has to find its anchor in the first commit for
 * `restoreReader` to restore it (see `restoredRowIndex`).
 *
 * The rows the first commit actually mounted are reported on the open trace as
 * `paintMounted` (the seeded window's own count stays in `paintRows`), so the
 * two numbers cannot be read for one another: a budgeted first frame reads
 * `paintRows=200 paintMounted=30`, which is the budget working, not the full
 * window laid out at paint time (perf/first-frame-rows).
 */
export const SWITCH_FIRST_PAINT_ROWS = 30;
/**
 * THE PAINTED-FRAME BOUNDARY'S CLOCK BACKSTOP (perf/first-frame-rows).
 *
 * The budget is spent in the first task AFTER the frame that paints the click
 * commit (`afterNextPaint`: a rAF callback, then a posted message - the same
 * boundary `painted` is stamped on). A frame callback needs frames, and an
 * invisible renderer (a hidden or occluded window) suspends them: a switch
 * made while the window is not painting would otherwise leave the pane on the
 * budgeted rows until it is shown again. After this bound the painted-frame
 * boundary has had its chance, so the rest of the window is restored anyway.
 * It sits well past a loaded machine's frame (the frame after the click
 * measured 56-62 ms on the operator's logs) and below the 500 ms open target,
 * so a visible switch always takes the painted-frame path.
 */
export const SWITCH_FIRST_PAINT_RELEASE_FALLBACK_MS = 250;
/**
 * Upper bound on automatic live-tail window retention so long open sessions
 * keep already-visible turns mounted across live appends/span expansions while
 * DOM virtualization keeps mounted DOM nodes constant.
 */
const MAX_LIVE_TAIL_WINDOW = 2000;

/**
 * The row index a saved reading place names, or -1 when it is pinned or not in
 * the loaded rows. A condensed bar exposes `firstId`, not the journal
 * placeholder's seg-span id, so both shapes match - the same anchor the paint
 * cache retained.
 */
function restoredRowIndex(
	rows: readonly Row[],
	restoredScroll: PaintedScroll | null,
): number {
	if (restoredScroll?.pinned !== false) return -1;
	return rows.findIndex(({ record }) =>
		record.kind === "collapsed_segment"
			? record.firstId === restoredScroll.id
			: record.id === restoredScroll.id,
	);
}

/**
 * Find a previously mounted anchor row in `rows` in O(1) for the common tail
 * append (`hintIndex`) and head prepend (`hintIndex + delta`) paths, falling
 * back to a scan only when earlier edits shifted indices.
 */
function findMountedAnchorIndex(
	rows: readonly Row[],
	anchorId: string,
	hintIndex: number,
	prevTotal: number,
): number {
	if (
		hintIndex >= 0 &&
		hintIndex < rows.length &&
		rows[hintIndex].record.id === anchorId
	) {
		return hintIndex;
	}
	const shifted = hintIndex + (rows.length - prevTotal);
	if (
		shifted >= 0 &&
		shifted < rows.length &&
		rows[shifted].record.id === anchorId
	) {
		return shifted;
	}
	for (let i = 0; i < rows.length; i += 1) {
		if (rows[i].record.id === anchorId) return i;
	}
	return -1;
}

/*
 * THE ROW BODY'S STYLE, HOISTED SO IT HAS ONE IDENTITY (remote-lag close-out).
 *
 * `MarkdownRenderer` carries a `memo`, and on the open path that memo is
 * load-bearing: react-markdown's parse + rehype pipeline is the single largest
 * cost inside the first transcript commit (measured: ~150 ms of a 579 ms task
 * on the S3 fixture, across the commits of one open). An INLINE
 * `styleProps={{...}}` object is a fresh reference on every render, so the memo
 * missed on EVERY commit, and every mounted message re-parsed its markdown each
 * time. These two objects are the only spellings now; a new size belongs here as
 * a third constant, never as an inline literal at a call site.
 */
const ROW_BODY_STYLE: MarkdownStyleProps = {
	fontSize: "var(--text-body-sm)",
	lineHeight: 1.6,
};
const ROW_BODY_STYLE_SMALL: MarkdownStyleProps = {
	fontSize: "var(--text-body-sm)",
	lineHeight: 1.6,
};

/**
 * DEV INSTRUMENTATION (UI perf audit P1/P4; PR-6): how many times the foot map
 * and the chat-entry list are rebuilt.
 *
 * Both are memos over the window's `visible` rows and both used to rebuild on
 * every streamed token. These counters are what the benches read to show the
 * per-token work an input signature removes - the same shape
 * `dbgCollapsePlanCalls` (`turn-collapse-model.ts`) and `dbgActiveCueScans`
 * (`use-active-checkpoint.ts`) use. Nothing at runtime reads them.
 */
export const dbgFeetRebuilds = { count: 0 };
export const dbgChatEntriesRebuilds = { count: 0 };
export const dbgRowGroupsRebuilds = { count: 0 };

/**
 * How far the render window may be extended to land its top edge on a run
 * boundary (the on-load fix, operator report 2026-09-28).
 *
 * The extension is the CHEAP half of alignment: a completed run the window's
 * edge cuts through lands its opening user row inside the list the plan reads,
 * so the bar gains the head row and the real duration in the same commit.
 * Three durable pages is the same order as `RECONCILE_TAIL_MAX_ENTRIES` and
 * covers every run whose collapse fills a screen; a run taller than this keeps
 * the window cut (renders cut at its top until the reader widens past it) —
 * since the end-loaded rule that costs the bar its Took clause, never the bar.
 * The cost of an extension is one heavier commit, not heavier DOM: a collapsed
 * run unmounts its hidden rows in the same render that plans them.
 */
const WINDOW_ALIGN_MAX_EXTRA = 300;

/*
 * The height the agent's turn-head mark adds to the entry it opens is
 * `turnMarkHeight(size)` (`agent-avatar-size.ts`): the box the setting picks
 * plus `mb-1`, from the SAME table `message-avatar.tsx` draws its class from, so
 * the DOM window's estimate cannot keep a 24px belief while the mark is 40. The
 * estimate is needed because an entry the window has not mounted has no measured
 * box, and the mark is only there when the turn has a head and the pane has a
 * mark (review round 1, R-5).
 */

/**
 * The head set for a pane with no picture: no mark is drawn, so there is nothing
 * to elect, and the empty set is what keeps the D11 render byte-identical.
 */
const NO_TURN_HEADS: ReadonlySet<string> = new Set();

/* (`ALIGN_WALK_MAX_PAGES`, the walk's bound, lives in `turn-collapse-model.ts`
 * beside the decision that spends it.) */

const QUIET_GROUP_UNITS_PER_SECOND = 1000;

/**
 * A quiet group's receipt span, in the seconds `formatDuration` reads, or null
 * when the group states none (a head-cut span carries null times - see
 * `QuietGroup` - and the bar then states no duration, the end-loaded rule).
 *
 * The span is RECEIPT time, not worked time: `Took` would claim work the bar's
 * own line does not count, so a group bar prints the duration bare.
 */
function quietGroupSpanS(group: {
	firstTs: number | null;
	lastTs: number | null;
}): number | null {
	if (group.firstTs === null || group.lastTs === null) return null;
	return (group.lastTs - group.firstTs) / QUIET_GROUP_UNITS_PER_SECOND;
}

/**
 * What a bar's appearance says out loud (the settle announcement's sentence).
 *
 * The bar's own words and quantities, so the announcement never states more
 * than the row does: the duration clause only when the bar carries one (a
 * head-cut bar does not — the number would be fabricated), the action count
 * only when non-zero. `formatDuration` is the bar's own formatter, so the
 * sentence and the row cannot disagree about "20m30s".
 */
// Failed jobs are informational on the wire too. Only the producer's actual
// completion verdict, with no useful output to surface, can replace Thinking.
const canFoldLiveJobResult = (
	record: Extract<TranscriptRecord, { kind: "custom" }>,
) =>
	(!record.jobStatus || record.jobStatus === "completed") &&
	jobResultStatus(record.text) === "completed" &&
	!jobResultMentionsOutput(record.text);

const ACTIVE_BAR_CLAIMED_ACTIVITIES = new Set([
	"running_tool",
	"running_tools",
	"composing",
	"queued",
	"text",
	"thinking",
]);

/**
 * What a bar's appearance says out loud (the settle announcement's sentence)
 * and what the context-menu Copy action puts on the clipboard.
 *
 * Uses the unified intent-first header model (`buildToolGroupHeader`) so copy,
 * visible text, and screen-reader announcements stay aligned and never emit
 * multi-bucket tool-count laundry lists. For quiet receipt groups with no
 * intents, states the honest receipt count (`at least N` when head-cut).
 */
function condenseSentence(segment: SegmentPlan): string {
	if (segment.facts.group !== null && segment.facts.group.family !== "wake") {
		const parts: string[] = [];
		const stated = `${segment.internal?.receipts ?? segment.facts.group.count}`;
		parts.push(
			segment.facts.partial
				? t("ui.chat.canonical.condense.at_least", { stated })
				: stated,
		);
		const spanS = quietGroupSpanS(segment.facts.group);
		if (spanS !== null && spanS >= 1) parts.push(formatDuration(spanS));
		const lead =
			segment.label ?? t("ui.chat.canonical.condense.turn_condensed");
		return t("ui.chat.canonical.condense.sentence", {
			lead,
			parts: formatList(parts),
		});
	}
	if (segment.facts.group !== null && segment.facts.group.family === "wake") {
		if (segment.facts.partial) {
			const minimum = t("ui.chat.canonical.turn_summary.wakes_at_least", {
				count: segment.internal?.receipts ?? segment.facts.group.count,
			});
			return t("ui.chat.canonical.condense.sentence_bare", { lead: minimum });
		}
		const header = buildToolGroupHeader({
			active: false,
			turnActive: segment.turnActive,
			intents: segment.facts.intents,
			latestIntent: segment.facts.latestIntent,
			actionCount: segment.facts.actions,
			partial: false,
			durationS: segment.facts.durationS,
			proseSummary: segment.facts.proseSummary,
			label: segment.label,
			labelKind: segment.labelKind?.kind ?? null,
			group: {
				count: segment.facts.group.count,
				spanS: quietGroupSpanS(segment.facts.group),
				family: segment.facts.group.family,
				firstTs: segment.facts.group.firstTs,
				lastTs: segment.facts.group.lastTs,
			},
			firstTs: segment.facts.firstTs ?? null,
			lastTs: segment.facts.lastTs ?? null,
			receiptCount: segment.internal?.receipts ?? segment.facts.group.count,
			receiptSender: segment.facts.receiptSender,
			mediaCount: segment.condensedMediaCount ?? 0,
		});
		if (header.copyText) {
			return t("ui.chat.canonical.condense.sentence_bare", {
				lead: header.copyText,
			});
		}
	}
	if (segment.facts.partial && segment.facts.actions > 0) {
		const minimum = t("ui.chat.canonical.turn_summary.actions_at_least", {
			count: segment.facts.actions,
		});
		if (segment.label) {
			return t("ui.chat.canonical.condense.sentence", {
				lead: segment.label,
				parts: minimum,
			});
		}
		return t("ui.chat.canonical.condense.sentence_bare", { lead: minimum });
	}
	const header = buildToolGroupHeader({
		active: false,
		turnActive: segment.turnActive,
		intents: segment.facts.intents,
		latestIntent: segment.facts.latestIntent,
		actionCount: segment.facts.actions,
		partial: segment.facts.partial,
		durationS: segment.facts.durationS,
		proseSummary: segment.facts.proseSummary,
		label: segment.label,
		labelKind: segment.labelKind?.kind ?? null,
		group: null,
		firstTs: segment.facts.firstTs ?? null,
		lastTs: segment.facts.lastTs ?? null,
		receiptCount: segment.internal?.receipts ?? null,
		receiptSender: segment.facts.receiptSender,
		mediaCount: segment.condensedMediaCount ?? 0,
	});
	if (header.copyText) {
		return t("ui.chat.canonical.condense.sentence_bare", {
			lead: header.copyText,
		});
	}
	const lead = segment.label ?? t("ui.chat.canonical.condense.turn_condensed");
	return t("ui.chat.canonical.condense.sentence_bare", { lead });
}

/**
 * Every row id a plan holds — the settle announcement's "was this run on
 * screen last pass" denominator (see that effect's comment).
 */
function planRowIds(runs: readonly RunCollapsePlan[]): Set<string> {
	const ids = new Set<string>();
	for (const run of runs) {
		for (const id of run.recordIds) ids.add(id);
	}
	return ids;
}

export type CanonicalTranscriptProps = {
	/** Supplied only by a writable local session. Child and library panes reset it. */
	providerRecovery?: ProviderRecovery | null;
	/**
	 * Inline status/recovery surface when Aida's empty conversation is actively
	 * waking, thinking, paused, held in another window, failed, or stalled.
	 */
	aidaWake?: Omit<AidaWakeStatusProps, "footWorking"> | null;
	/**
	 * Stages an editable reply. Omitted on read-only or unavailable panes.
	 */
	onComposeReply?: ComposeInlineReply;
	/** Ambient provider-action opt-in; absent read-only panes always remain false. */
	providerLoginEnabled?: boolean;
	frontend?: CanonicalFrontendState | null;
	transcript: TranscriptState;
	/** The active conversation's public queue projection, never the drawer's draft state. */
	inlineAskFeed?: {
		sessionId: string | null;
		items: readonly InlineAsk[];
		sent?: SentAsk;
		onAnswer?: (request: InlineAskReveal) => void;
	};
	gate: PendingDesktopGate | null;
	/** The owner is generating and nothing has painted yet for this turn. */
	waiting: boolean;
	/**
	 * A send from this conversation has been admitted and produced nothing yet.
	 *
	 * The one input here that is the APP's fact rather than the owner's: it is
	 * true from the moment an admission request is issued. It exists because a
	 * cold send spends seconds inside that request and the transcript used to
	 * show the user's own bubble and then nothing, which reads as the message
	 * having been dropped. See `working-line-model.ts` for the copy rule this
	 * branch is held to.
	 */
	starting: boolean;
	/**
	 * The record this send painted, which the wait's clears measure from.
	 *
	 * Passed rather than looked up here because the anchor is the app's own
	 * memory of its send, not a property of the transcript: see
	 * `ownerAnswered` for why a clear scoped to the tail of the list is a
	 * different (and wrong) rule.
	 */
	startingAfterId?: string | null;
	/**
	 * Whether the admitted send is still in its CREATE hop - no session id yet -
	 * which is what moves the wait line's label from `waiting for the agent` to
	 * `starting the session`.
	 *
	 * Passed from the page that owns the latch rather than re-derived here: the
	 * fact is the draft row's `sessionId`, and the page stitched it with the
	 * latch in the same expression that decided `starting`, so the two cannot
	 * disagree about which half of the wait is on screen.
	 */
	startingSession?: boolean;
	cloudWait?: "starting" | "waiting";
	/**
	 * When the admitted send was issued (epoch ms), or null when nothing is
	 * admitted - the anchor the line's clock counts from.
	 *
	 * WHY IT IS NOT THIS COMPONENT'S MOUNT. The wait outlives every pane that
	 * renders it (the flip, a switch away and back), and the clock's contract is
	 * that the number never restarts under the reader; the anchor is the press's
	 * own instant, persisted on the draft row. See
	 * `WorkingLineInput.startingSince`.
	 */
	startingSince?: number | null;
	/**
	 * A Stop press is in flight for this conversation (the page's own fact):
	 * the working line relabels to the cancel-in-progress rung while it holds.
	 *
	 * Passed through to `workingLineInputFor` untouched - see
	 * `WorkingLineInput.stopping` for why the rung exists and why it carries no
	 * clock.
	 */
	stopping?: boolean;
	/**
	 * The image-gen card's Cancel path: the page's turn-interrupt press
	 * (`chat-page.tsx`'s `stop`, as `chat-content.tsx` folds it into
	 * `canonicalStop`), handed down so a running generation can be cancelled
	 * from its own card.
	 *
	 * THE SAME WRITE PATH the composer's Stop and Escape already take - never a
	 * second interrupt mechanism - which is why it arrives as the callback and
	 * is not re-derived here. PROVIDED ONLY WHERE A PRESS CAN WORK: the call
	 * site passes it when the backend advertises `session_interrupt` and the
	 * pane is not terminal (`canonicalStop`'s own two terms), so an absent prop
	 * means the card renders no Cancel control at all - never a button whose
	 * every press would answer "nothing was running".
	 *
	 * The restart and steer affordances are DELIBERATELY not wired: the named
	 * op for a regenerate press is not defined yet (the image-gen programme's
	 * frozen facts), so integration provides Cancel alone and the slots are
	 * demonstrated in stories until the op is named.
	 */
	onInterruptTurn?: () => void;
	/**
	 * The disputed idle is standing (the page's own fact): an `idle` receipt
	 * arrived while the pane still claimed a live turn.
	 *
	 * Passed through to `workingLineInputFor` untouched - see
	 * `WorkingLineInput.idleDisputed` for why the claim stays and only the
	 * clock is withheld (UX round 2, U9).
	 */
	idleDisputed?: boolean;
	/**
	 * The working line to paint, for a surface whose line does NOT come from this
	 * pane's own live session — today the run panel's child reader.
	 *
	 * OMITTED is every existing caller, and it must stay bit-for-bit what it was:
	 * the line is derived from this pane. A VALUE paints that line instead, and
	 * `null` paints none.
	 *
	 * WHY THE CHILD READER NEEDS IT (`working-line-model.ts` cannot answer for a
	 * child). A child's activity IS on the wire, but not in the reader's records:
	 * the reader renders the child's DURABLE page, and `transcript-reducer.ts`
	 * reduces every durable tool row to `phase: "done"` — the tool arm of
	 * `durableRecord` (`:1867`, declared `:1661`) — so for the props this reader
	 * passes (neither `waiting` nor `starting`) `deriveWorkingLine` over those
	 * records paints NOTHING and returns `null` (`working-line-model.ts:600`). The
	 * relay's progress string is the only place the child's own fact exists, so the
	 * reader hands the line in from the roster row it already holds
	 * (`deriveChildWorkingLine`, `run-detail-model.ts`).
	 *
	 * WHY `waiting`/`starting` WERE THE WRONG CHANNEL. `waiting` makes the
	 * derivation read THIS pane's records — for the reader those are the child's
	 * durable rows, which carry no running tool, so the one thing it could then say
	 * is `thinking` (the batch arm has nothing to count) while claiming a phase it
	 * cannot know. `starting` names a send THIS app admitted, and the admitted-send
	 * rung belongs to the pane that issued the send: a child reader can never be
	 * that pane (see its own comment). Neither prop can carry a fact that arrived on
	 * the wire about somebody else's conversation, which is why this is a third
	 * input rather than a re-reading of the two that are already here.
	 */
	workingLine?: WorkingLineState | null;
	loadingOlder: boolean;
	/**
	 * Fetch the next durable page. Resolving `false` rather than rejecting is
	 * what lets the paging policy count failures and stop retrying on its own
	 * (clause G); a caller that cannot report failure gets an unbounded retry
	 * loop or no retry at all, and neither is the contract.
	 */
	onLoadOlder: () => Promise<boolean>;
	/**
	 * The outcome-aware form of `onLoadOlder`, passed straight to the scroll pump
	 * so a lost race is not read as a failure. Optional: a caller with only the
	 * boolean keeps the old behaviour.
	 */
	onLoadOlderOutcome?: () => Promise<LoadOlderOutcome>;
	/** Selected session; unlike the streamed id, it can name a view before its first page. */
	pagingSessionId?: string | null;
	/** New chats that have never shown history need no automatic opening fill. */
	pagingNewSession?: boolean;
	/** The session hook's single statement that the last ask failed. */
	olderFailed?: boolean;
	/**
	 * Re-ask the conversation's authoritative history read. Optional; see
	 * `OlderHistorySlot`'s prop of the same name — it is the control on the
	 * slot's `unproven` arm, and without it that arm states the fact and drops
	 * the control.
	 */
	onRetryHydration?: () => void;
	/**
	 * Lazily hydrate a server-projected `collapsed_segment` span when the reader
	 * expands its `<TurnSummary>` bar, presses "Show N more steps", or jumps to a
	 * buried row inside it.
	 */
	onExpandSpan?: (
		spanStartId: string,
		spanEndId: string,
		afterId?: string,
		onBeforeCommit?: () => void,
	) => Promise<{
		has_more_in_span?: boolean;
		next_after_id?: string | null;
	} | null>;
	/**
	 * Fetch a condensed history window centered on `aroundId` when Find/Jump
	 * targets an interior row buried inside an unhydrated `collapsed_segment` or
	 * off-page.
	 */
	onLoadAround?: (aroundId: string) => Promise<boolean>;
	/**
	 * The older-history row's transport truth, where the caller knows it better
	 * than `status` does.
	 *
	 * The slot drops its retry while the transport is down, because a retry that
	 * cannot succeed must not be painted beside the transcript's own notice
	 * (`older-history-slot.tsx`). For a pane whose rows came from the session's
	 * own stream, `status` is that answer and stays it; this prop exists for a
	 * caller painting these rows from something else. The child reader's page is
	 * a read-only GET whose own `status` is a static `"live"` (there is no stream
	 * of ITS to be connecting or reconnecting on), so without it a child's failed
	 * page offers a `Try again` that cannot work while the parent's identical
	 * failure goes quiet — the asymmetry design round 1's D2 measured.
	 *
	 * Omitted, nothing changes: the row reads `status !== "live"` exactly as it
	 * always has.
	 */
	olderTransportDown?: boolean;
	/**
	 * The open frame's facts for this pane's page (`open-frame.ts`), or nothing.
	 *
	 * WHAT IT REPLACES, and it is the whole point of this prop: condensation here
	 * is a pure function of the LOADED rows, so a settled run whose head lies
	 * above the page condenses from a fragment - a minimum count, no duration -
	 * and this pane then spends the next several hundred milliseconds growing the
	 * bar one `/history` page at a time (the align walk below). With the facts,
	 * the bar states the turn's own figure on the frame it is first seen, and the
	 * walk stands down for that run. Absent is every old backend, every
	 * `building` answer, every peer's conversation and the child reader: today's
	 * behaviour, exactly.
	 */
	openFrame?: OpenFrameFacts | null;
	/**
	 * Display-only hint seeded from the paint cache that older rows exist above
	 * the cached window (`transcript.hasMore` stays false while stale so paging
	 * cursors never fire against stale rows).
	 */
	cachedOlderRowsExist?: boolean;
	containerRef: RefObject<HTMLDivElement>;
	/** Reuse the page's Jump to latest flight for a focused End. */
	onJumpToLatest?: () => void;
	isSmallView: boolean;

	/**
	 * The agent's picture for THIS conversation, or null when it has none.
	 *
	 * WHY IT IS A PROP AND NOT A STORE READ. The picture is keyed by an agent id,
	 * and a conversation carries its agent's NAME and nothing else
	 * (`SessionBinding`); the page is the one place that can join the two, holds
	 * the `useAgentAvatar` subscription, and hands the transcript the URL. The
	 * pane's rows stay a pure function of their props, so their memo still
	 * compares a string.
	 *
	 * Omitted/nulled is every existing caller and every story: nothing new
	 * renders, and the transcript is byte-for-byte the one D11 left.
	 */
	agentMark?: AvatarMark | null;
	/**
	 * The speaking agent's NAME, beside the picture it belongs to.
	 *
	 * The image's accessible name is the agent's name, not the role word (review
	 * round 1, R-3): the row already announces "Agent message", so a mark labelled
	 * "Assistant" repeated the register and named nobody. Null means the page
	 * could not resolve a name, and the mark is then decorative.
	 */
	agentName?: string | null;

	status: CanonicalTranscriptStatus;
	/** The opening wait line already reports progress during a brief stream handoff. */
	deferReconnectNotice?: boolean;
	/** The published failure state: one product sentence and its action. */
	failure: SessionFailureNotice | null;
	/**
	 * Is an authoritative page for THIS session still owed?
	 *
	 * The hold stand-down below asks this and not `status`, because the two
	 * disagree in both directions on this path: `Retry` re-arms the stream as
	 * `connecting` in front of a conversation a completed read has already proven
	 * EMPTY, and a cold session's `cursor_missing` snapshot goes `live` without
	 * ever hydrating. Required rather than defaulted, like `onReconnect`: the
	 * caller that owns the reader is the only thing that can answer it, and a
	 * default would let a new call site collapse a conversation nobody has read
	 * yet.
	 *
	 * It is the SAME composed value the composer band reads as `isHydrating`
	 * (`CanonicalSessionHandle.awaitingHydration`), not a second derivation: a
	 * session-less draft owes no page, and `hydrated` alone cannot say so - it is
	 * false for a pane that will never have a session to hydrate. The rule and
	 * its failing shapes live in `transcriptPaneHoldsPlaceholder`.
	 */
	awaitingHydration: boolean;
	/**
	 * Has the conversation's history been PROVEN read (the session view's
	 * `hydrated`)?
	 *
	 * This is the older-history slot's end-claim gate, and deliberately a
	 * separate fact from `awaitingHydration`: `has_more: false` may come from a
	 * read that could not see the conversation at all (a stored remote session's
	 * cold open answers from a facade with no owner), and only proof makes "Start
	 * of conversation" honest. `awaitingHydration` says whether a page is still
	 * OWED; this says whether one has been READ — both false/true while owed, and
	 * the pair is what lets the slot hold "not loaded" rather than claiming an
	 * end nobody established (remote-load-hydration).
	 *
	 * OPTIONAL, DEFAULTING TRUE, and the default is a stated claim rather than a
	 * convenience: a caller that does not pass it asserts its rows are read whole
	 * — the child reader's page (a direct read of the child's own transcript), a
	 * story fixture, and the legacy callers all are. The chat pane, the one
	 * caller that can be owed a page, passes the session view's `hydrated`; a
	 * future caller that can be owed one must pass it too, or its slot can claim
	 * an end nobody has established.
	 */
	hydrationProven?: boolean;
	/**
	 * Whether a history read is OUT for this session — the session view's
	 * `historyReadPending` (`use-canonical-session`), true while a
	 * `reconcileTail` walk is in flight.
	 *
	 * What it does: the `unproven` end's "Try again" is a control whose press
	 * must be answerable, so while the read it fired is out the slot paints the
	 * pending row instead of repainting the identical "not loaded" row
	 * (UX round 1, U1; the session hook also refuses to stack a second walk
	 * while one is out). Optional, defaulting false — the conservative
	 * direction: a caller that omits it paints no pending state, which is a
	 * missed acknowledgement rather than a claim nobody made. The chat pane,
	 * the one caller with a walk to track, passes the view's own fact.
	 */
	historyReadPending?: boolean;
	/**
	 * True while the rows below came from the local paint cache rather than from
	 * the owner (M2).
	 *
	 * It is a rendered state, not a hint: rows stay at full `ink` (a cached row is
	 * a real row, and opacity is banned as a state signal in this system), and
	 * what says "newer messages may be on the way" is ONE loading indicator in the
	 * transcript's foot slot (`data-lo-stale-caption`), the row reserved for the
	 * working line, so its removal moves nothing.
	 */
	stale?: boolean;
	/**
	 * How long the cached paint stands before `stale` says so, in ms.
	 *
	 * The policy lives in `use-stale-indicator-hold.ts` with the measurement that
	 * chose it; this prop exists because the hold is a policy and a caller can
	 * honestly have a different one (a zero states the signal at once, which is
	 * also how the rendered-markup tests reach the post-threshold state without a
	 * clock). Omitted is the shipped hold.
	 */
	staleIndicatorDelayMs?: number;
	/**
	 * A turn was running when this paint was stored (the cache's `busy`).
	 *
	 * Seeds the working line for the revalidate window, so a return to a running
	 * session does not paint idle chrome for as long as the page takes. It is
	 * presentation ONLY: the snapshot withdraws it, and it never reaches the
	 * composer's send mode or the interrupt path.
	 */
	paintRunning?: boolean;
	/**
	 * Where the reader was when this paint was stored (the cache's `scroll`).
	 *
	 * Applied ONCE, in the mount's layout phase, so the first frame of a return is
	 * already the reader's own place rather than the bottom. The paint cache only
	 * supplies a scrolled-up place measured within its 5-minute TTL. Absent,
	 * pinned or a row this transcript no longer holds all end at the tail - the
	 * scroller's default - so a miss costs the reader nothing.
	 */
	restoredScroll?: PaintedScroll | null;
	/**
	 * INTERNAL: whether this pane's FIRST render already held the snapshot - the
	 * prewarmed replay's immediate mount, as opposed to a deferred mount whose
	 * snapshot folds later. Written by the `CanonicalTranscript` wrapper and read
	 * once at the pane's own mount by the seeded-switch first-commit row budget
	 * (`SWITCH_FIRST_PAINT_ROWS`). Absent or false on every other mount.
	 */
	initialSnapshotInHand?: boolean;
	/**
	 * Whether the cached paint behind these rows is the WHOLE conversation - the
	 * cache entry's `complete` - or absent when no paint seeded this pane.
	 *
	 * WHY THE COLUMN READS IT (P2 of the session-switch plan). Top alignment is
	 * this column's default in the top-down scroller, and it is right for a
	 * conversation that fits and wrong for a cached FRAGMENT, which gets
	 * `mt-auto` (bottom packing) instead: when the taller page lands the column
	 * overflows, and top-aligned rows would drop to the bottom in one frame
	 * (measured: first visible row +200.6 px, last row +212.6 px, 26/26 and 16/16
	 * runs at 500/700 KB tool results). Keep the fragment's anchor until usable
	 * history arrives, independently of the owner's metadata. Null or absent
	 * means no cached coverage controls the layout (`paint-top-anchor.ts`).
	 */
	paintComplete?: boolean | null;
	/**
	 * True when this conversation is owned by another device (the catalogue's
	 * placement fact or row `locality`, `remoteOwnedId`). Changes only the WORDS
	 * of the loading indicator: for a peer's conversation every wait this pane
	 * shows before the history is proven is the sync from that device, and
	 * "Syncing from your other device…" is the one label that says why it can take
	 * longer than a local open. Optional, defaulting false: absence is not proof of
	 * remote, and a caller that omits it gets the local labels.
	 */
	remote?: boolean;
	/**
	 * True when the backend says this conversation is not on this machine (M6).
	 *
	 * A distinct state rather than the failure notice, because that notice is
	 * about a TRANSPORT that may recover; the path that reaches this one is the
	 * notification click, which deliberately does not validate the id first and
	 * therefore needs words for "this conversation is gone" with no round trip
	 * spent to learn it.
	 */
	missing?: boolean;
	/**
	 * The `missing` conversation was deleted as a TEMPORARY chat (the core's
	 * tombstone): the notice becomes the temporary tombstone with "New temporary
	 * chat" and "Back to chats" (`missingSessionNotice`). Ignored unless `missing`.
	 */
	missingTemporary?: boolean;
	/**
	 * The `missing` conversation still exists on another device, which no longer
	 * lets this one view it: the notice says so and offers `onReconnect` as "Try
	 * again". Ignored unless `missing`.
	 */
	accessEnded?: boolean;
	/** The owning device's name for that notice, when this window knows it. */
	ownerDevice?: string | null;
	/**
	 * Side-conversation launch target for selection toolbars when side
	 * conversations are available for this session (local, non-temporary, real
	 * session with `side_conversations` capability enabled).
	 */
	sideConversation?: SideConversationSelectionTarget;

	/**
	 * Which conversation's rows this is, for attachment resolution — defaulting
	 * to the live session's own.
	 *
	 * Supplied by the run panel's child reader, whose rows belong to a CHILD
	 * conversation inside the same session: a child's images are digests in the
	 * shared store and are served by the child-scoped route, which the parent's
	 * route refuses. Left undefined here, the scope is derived from `frontend`,
	 * which is the live session and the right answer for the main transcript.
	 * The reader passes its own because it deliberately hands `frontend={null}`
	 * to switch the rest of the live-session machinery off.
	 */
	attachmentScope?: AttachmentScope | null;
	/** A child reader can open documents in its parent without inheriting its composer. */
	toolCanvasOwner?: string;
	/**
	 * The conversation a quote from a row is staged under.
	 *
	 * Handed in by `chat-content.tsx` as the SAME expression the composer is
	 * given as its `conversationId`, and the value is load-bearing: the
	 * conversation input store's replies (and the composer's `ReplyPreview`
	 * above them) are keyed per conversation, so a transcript that invented its
	 * own id here would stage a quote into a key nobody paints and the press
	 * would look like a no-op. Absent on a surface with no composer to receive
	 * it (stories, the run panel's child reader), which is why it is optional
	 * and why the toolkit does not mount without it.
	 */
	conversationId?: string;
	/**
	 * Tool call ids whose first label read is still in flight
	 * (`CanonicalSessionView.labelPending`). Such a row paints its object column
	 * EMPTY rather than the output stand-in, so the first frame of an open never
	 * shows a call's result where its command belongs. The hold ends with the
	 * first request's answer, or after `LABEL_HOLD_MAX_MS` when none comes.
	 * Optional: surfaces with no live stream (stories, the run panel's child
	 * reader) have nothing pending.
	 */
	labelPending?: ReadonlySet<string>;
	/**
	 * §F3's PER-MESSAGE FAILURE STATE, addressed to the one row it describes.
	 *
	 * WHY IT TRAVELS AS A RECORD ID (§F3, UX round 1's U4). The failure used to be
	 * stated by a paragraph above the composer - one register for a whole screen's
	 * worth of failures - and §F3 moves it onto the message: the class's own
	 * sentence with the remedies that resolve it. The address is the transcript's
	 * own id (`record.id`, the id the durable row will carry if it ever lands), so
	 * the line cannot attach to a neighbouring turn, and the row that wears it is
	 * the only one that re-renders when it changes.
	 *
	 * EVERY POST-PAINT FAILURE wears it now (S4): the store keeps the row and
	 * classifies the failure on it, so this surface - which the unknown class
	 * already had - became the one place every class states itself. See
	 * `UndeliveredTurn` for the copy and control rules.
	 */
	undelivered?: UndeliveredTurn | null;
	/** Independent failed sends can outlive a later draft and its admission. */
	undeliveredById?: ReadonlyMap<string, UndeliveredTurn>;
	/**
	 * Whether a held row's column should show the LATE-HOLD mark
	 * (`CanonicalSessionView.labelHoldLate`): the hold has outlived
	 * `LABEL_HOLD_MARK_MS`, so the cell states that a value belongs there instead of
	 * staying silent about it. Static and textless; see the cell in `tool-row.tsx`.
	 */
	labelHoldLate?: boolean;
	/**
	 * Tool call ids whose HOLD a refusal ended and whose MARK stands in its place
	 * (`CanonicalSessionView.labelMarked`). Such a row paints the mark rather than the
	 * output stand-in while a later read may still name it - the two routes that reach
	 * a refused stand-down look identical at the moment of the decision, and only one of
	 * them may never show the call's output. The command or the backstop's stand-in
	 * replaces it.
	 */
	labelMarked?: ReadonlySet<string>;
	/**
	 * What the backend refused to copy out (`materialisable: false` in the
	 * user-attachment inventory; core PR #3042 QA round 3, Q1), by digest, by
	 * the inventory's message + kind + position, and by origin path - an inline
	 * file under 768 B has no digest (QA R5 Q2). The sent-file cards and
	 * pictures here are painted from loaded records, which carry no verdict, so
	 * they read it from this (`refusalVerdict`). It also says when a verdict
	 * is NOT KNOWN yet (QA R6 Q3: the inventory is loading or failed, or a
	 * just-sent block awaits the re-read), and that withholds every path
	 * action. Absent = no refusals: the `session_attachments` capability alone
	 * governs (an older backend, a child reader).
	 */
	refusedAttachments?: AttachmentRefusals;
	/**
	 * Re-arm the session's stream and history read.
	 *
	 * Required rather than optional: every caller of this component has a
	 * session handle to hand it, and a failure notice with no action is what
	 * this surface is being fixed to stop showing.
	 */
	onReconnect: () => void;
	/**
	 * Where the missing notice's way out goes: the ROUTE move, owned by the page
	 * that holds `navigate` (agent review round 1 / QA round 1, Q1). The store
	 * action on the button stages the fresh draft and clears the dead selection;
	 * this lets the address follow, or a reload would re-open the conversation the
	 * press just left. Optional because the transcript also renders on surfaces
	 * with no route (stories, the run panel's child reader).
	 */
	onStartNewChat?: () => void;
};

/**
 * §F3's line under a message that did not go out, with the fix its cause earns.
 *
 * THE FIX IS NEW (D3, onboarding friction 2026-11): 62 external users pressed
 * "Send again" here, and for three causes a resend cannot work - nothing
 * connected, no model chosen, the background service not answering - the row
 * offered only that press. `recoveryForFailure` names the fix from the code and
 * sentence the store kept, with the composer's LIVE verdict as the tie-breaker
 * (a row that failed while the service was down is fixed by reconnecting). A
 * configuration fix REPLACES "Send again" (the resend would fail identically
 * until it is applied); a reconnect sits BESIDE it.
 *
 * A component of its own so the two reads it needs (provider census, server
 * health) mount only for the one row that is undelivered, never for every
 * user row in the transcript.
 */
export const UndeliveredLine: FC<{ undelivered: UndeliveredTurn }> = ({
	undelivered,
}) => {
	useI18nLocale();
	const { needsProvider, needsModel, isKnown } = useProviderStatus();
	const serverOffline = useServerOffline();
	const serverUpdating = useServerUpdating();
	const block = sendBlockFor({
		noProvider: needsProvider,
		noModel: needsModel,
		serverOffline,
	});
	const recovery = recoveryForFailure({
		code: undelivered.code,
		message: undelivered.message,
		cause: undelivered.cause,
		block,
		/*
		 * U2: a configuration cause retires once the live verdict is READ and
		 * clear. Offline outranks it inside `sendBlockFor`, so a read taken while
		 * the service is down never counts as "fixed".
		 */
		verdictKnown: isKnown && !serverOffline,
	});
	const fix = useSendRecoveryAction();
	// While main's update window is open and the strip's `updating` row speaks for
	// the episode, an update-labelled row failure is a second red telling of one
	// fact. Withheld at render only: unknown-outcome state (`transport.failed`)
	// stays in the store and re-asserts after close if still unresolved.
	if (
		undeliveredSuppressedForUpdate({
			code: undelivered.code,
			updating: undelivered.updating,
			serverUpdating,
		})
	)
		return null;
	return (
		<UndeliveredLineView
			sentence={undeliveredSentence({
				message: undelivered.message,
				recovery,
				block,
				/*
				 * Q2: the row's Reconnect states its result here, as the composer's
				 * does; only a reconnect's outcome belongs to this row.
				 */
				outcome: recovery === "reconnect" ? fix.outcome : null,
			})}
			recovery={recovery}
			offerSendAgain={undelivered.retry !== false && keepsSendAgain(recovery)}
			retryDisabled={undelivered.retryDisabled}
			busy={fix.busy}
			onFix={fix.run}
			onSendAgain={undelivered.onSendAgain}
			onEdit={undelivered.onEdit}
		/>
	);
};

// ---------------------------------------------------------------- rows

/**
 * The two controls §F3's line offers, bound to the message they resolve, and
 * the class's own copy for it.
 *
 * `Send again` re-issues the SAME payload through the composer's own send door
 * (so the store's unchanged-payload guard is satisfied by construction, not by a
 * second code path), and `Edit` returns the payload to the box - idempotent
 * with the act the failure's row already performs - reached from the message the
 * restore is about.
 *
 * GENERALISED FROM THE UNKNOWN CLASS TO EVERY POST-PAINT ONE (S4). For a
 * failure the STORE classified, the sentence is the class's own
 * (`sendFailureCopy`'s message, carried on the draft row as `error`) and
 * `retry` is the same call's verdict on whether a press can work - so this
 * line no longer states the fixed `Not delivered` over a refusal whose remedy
 * is an edit, and it no longer offers `Send again` where the daemon would only
 * refuse again. The reconnect-held claim is the one source with neither fact
 * (nothing classified it), and it keeps the fixed sentence and both controls.
 */
export type UndeliveredTurn = {
	recordId: string;
	/** The class's sentence, or absent for a claim nothing classified. */
	message?: string;
	/** Whether a press can work. Absent means the held claim's rule: it can. */
	retry?: boolean;
	/**
	 * Whether the payload is BACK IN THE COMPOSER unchanged, so this press would
	 * send the message the box already holds (UX round 1, U4).
	 *
	 * The row stays - for an unknowable outcome it IS the message's fate
	 * statement - but two live affordances for one payload read as two messages.
	 * Dimmed with `aria-disabled` and a refused click rather than `disabled`,
	 * for `older-history-slot.tsx`'s own reason: a `disabled` button cannot hold
	 * focus, and the keyboard reader who just put the payload back in the box is
	 * the reader most likely to be on this control. Absent means "not disabled",
	 * so every pre-U4 caller keeps the button as it was.
	 */
	retryDisabled?: boolean;
	/**
	 * The machine code the store kept for this failure (`draft.errorCode`), so
	 * the row can name the fix its cause earns (`recoveryForFailure`, D3).
	 * Absent for a claim nothing classified.
	 */
	code?: string;
	/** Store provenance that `message` was rendered for a server-update episode. */
	updating?: boolean;
	/**
	 * The configuration cause the store classified this failure by
	 * (`draft.errorCause`, agent review round 1 R1), so the row can name its fix
	 * although its sentence is this app's own rather than the backend's.
	 */
	cause?: FailureCause;
	onSendAgain: () => void;
	/** Absent when a newer draft owns the editor; only the receipt can be retried. */
	onEdit?: () => void;
};

/**
 * What a user row's attached picture is called, positionally — the rule this
 * file has always labelled those tiles with, hoisted so the carousel's filmstrip
 * and title reuse the same sentence (see `fold-media.tsx`'s twin).
 */
/**
 * Open / reveal / copy-path for a picture the PERSON attached.
 *
 * A pasted screenshot has no path, only a retained digest; the backend copies
 * it out under a real name (`materialiseUserAttachment`) at action time, and the
 * canvas opens that copy - a real path, so the tab survives a restart. Only for
 * a local conversation whose backend can do it (the route 404s otherwise, which
 * the menu reports as a failure toast, never silently). Absent, the picture keeps
 * the actions its blob/data source allows.
 */

function userImagePathActions(
	image: TranscriptImage,
	scope: AttachmentScope | null,
	conversationId: string | undefined,
	remote: boolean,
	capable: boolean,
): ImagePathActions | undefined {
	const digest = image.attachment;
	const sessionId = scope?.sessionId;
	if (!capable || !digest || !sessionId || remote || scope?.childId)
		return undefined;
	const resolvePath = () => materialiseUserAttachment(sessionId, digest);
	return {
		resolvePath,
		onShowInCanvas: conversationId
			? () => {
					void resolvePath()
						.then((path) => openPathInCanvas(conversationId, path))
						.then((opened) => {
							if (!opened) showErrorToast(t("ui.canvas.files.prepareError"));
						})
						.catch(() => showErrorToast(t("ui.canvas.files.prepareError")));
				}
			: undefined,
	};
}

const userImageLabel = (
	image: TranscriptImage,
	index: number,
	count: number,
): string => attachedImageLabel(image.name, index, count);

/**
 * Answer and tool rows differ from the user row in the NOUN only: a
 * picture the row carries is an "Image", the same noun the condensed strip's
 * tiles use (`fold-media.tsx`), while the wire's own name wins where one
 * travelled (a read row's screenshot keeps its filename).
 */
const pictureLabel = (
	image: TranscriptImage,
	index: number,
	count: number,
): string => image.name ?? imageLabel(index + 1, count);

/**
 * The audio sibling of `pictureLabel`: the same rule (the wire's own name
 * wins where one travelled), the material's noun otherwise.
 *
 * "Sound" rather than "Generated voiceover": THIS seat knows the ref, not the
 * call — a tool row's artifact is named by what it is here, the same reason its
 * picture sibling says "Image" and not "Generated image" (the card, which does
 * know the call, is the seat that spells the producer's noun).
 */
const toolAudioLabel = (
	audio: TranscriptImage,
	index: number,
	count: number,
): string => audio.name ?? soundLabel(index + 1, count);

const MAX_USER_CLAMP_CACHE = 512;
const userRowClampCache = new Map<
	string,
	{
		readonly text: string;
		readonly widthBucket: number;
		readonly overflows: boolean;
	}
>();

function userClampWidthBucket(): number {
	return typeof window === "undefined" ? 0 : Math.round(window.innerWidth / 16);
}

function readCachedUserClamp(id: string, text: string): boolean | undefined {
	const entry = userRowClampCache.get(id);
	if (
		!entry ||
		entry.text !== text ||
		entry.widthBucket !== userClampWidthBucket()
	) {
		return undefined;
	}
	return entry.overflows;
}

function writeCachedUserClamp(
	id: string,
	text: string,
	overflows: boolean,
): void {
	if (
		!userRowClampCache.has(id) &&
		userRowClampCache.size >= MAX_USER_CLAMP_CACHE
	) {
		const oldest = userRowClampCache.keys().next().value;
		if (oldest !== undefined) userRowClampCache.delete(oldest);
	}
	userRowClampCache.set(id, {
		text,
		widthBucket: userClampWidthBucket(),
		overflows,
	});
}

const UserRow = memo(function UserRow({
	record,
	restoreClamp = false,
	isSmallView,
	scope,
	capable,
	refusedAttachments = NO_REFUSALS,
	conversationId,
	undelivered = null,
	remote = false,
	placementKnown = false,
	sideConversation,
}: {
	record: Extract<TranscriptRecord, { kind: "user" }>;
	restoreClamp?: boolean;
	isSmallView: boolean;
	scope: AttachmentScope | null;
	capable: boolean;
	refusedAttachments?: AttachmentRefusals;
	conversationId?: string;
	/** §F3's per-message failure state, when this row is the one it names. */
	undelivered?: UndeliveredTurn | null;
	/** Hoisted from `CanonicalTranscriptPane` so rows do not scan `sessions` per store write. */
	remote?: boolean;
	placementKnown?: boolean;
	sideConversation?: SideConversationSelectionTarget;
}) {
	/*
	 * The element a highlight has to BEGIN inside to count as a quote of THIS
	 * turn. The wrapper rather than the bubble's inner box: the bubble is the
	 * whole of a user turn, so a highlight anywhere in it is a highlight of this
	 * turn's words - and it is where the highlight begins that decides which turn
	 * owns it, so that decision is made against the widest box that is still this
	 * turn.
	 *
	 * No `group` class: it existed only for the toolkit's hover reveal, and the
	 * affordance is raised by a highlight now (`quote-toolkit.tsx`).
	 */
	const turnRef = useRef<HTMLDivElement>(null);
	/*
	 * The one string this row translates is the disclosed body's own label, and a
	 * `memo` row does not re-render for a locale change by itself: `App` subscribes
	 * and re-renders, but this component's props have not moved, so the row would
	 * keep the language it was first painted in. Hence its own subscription - the
	 * per-surface one the mesh components carry for the same reason.
	 */
	useI18nLocale();
	/*
	 * Which link on this turn the toolbar is about, if any. ONE subject per row,
	 * decided by one hook (`use-link-subject.ts`), because the alternative is one
	 * hover state per link and therefore two toolbars on screen at once or a
	 * toolbar left behind by a link that scrolled away.
	 */
	const link = useLinkSubject(turnRef);
	/*
	 * The turn's own text, split from the reply markup a quoted send carries.
	 *
	 * This is the canonical path's half of what `message-paper.tsx` does on the
	 * legacy one, and it is not cosmetic: `buildSendPayload` prefixes
	 * `<reply-to>…</reply-to>` onto the payload at the send boundary, so without
	 * this split a turn that was itself a reply paints its own tags as literal
	 * text through `MarkdownRenderer`. Memoized because `parseReplies` mints a
	 * fresh uuid per reply, so an unmemoized call would hand `ReplyPreview` a new
	 * key on every render of every row.
	 *
	 * `parseReplies` reads that prefix across newlines, which is what makes this
	 * hold for the multi-paragraph turn that is the common case rather than for
	 * one-line ones only.
	 *
	 * A `$skill` INVOCATION IS READ HERE FIRST, and for the same reason the reply
	 * split happens here rather than downstream: this string is what the row paints
	 * AND what the turn's own Copy and Quote read (`bodyText` below), so a payload
	 * still standing in for the typed line would be quoted and copied as a wall of
	 * SKILL.md. `skill-row.ts`'s `displayTextOf` is the one derivation, for both
	 * payload shapes; `record.skill` below is the legacy seal built from it at
	 * record time.
	 */
	const bodyText = useMemo(() => displayTextOf(record.text), [record.text]);
	const {
		markdown: inlineMarkdown,
		quotes: inlineQuotes,
		plainBody,
		sentinelPrefix: inlineQuoteSentinel,
	} = useMemo(() => extractInlineQuotes(bodyText), [bodyText]);
	/*
	 * The seal the reducer stamped beside the text, when this row is an
	 * invocation. Read off the RECORD rather than off the parse above so the row
	 * and the reducer cannot disagree about whether a message is one of these: the
	 * reducer's answer is the one the equality gate, the tests and every other
	 * reader of the record already share.
	 */
	const seal = record.skill;
	/*
	 * The skills this turn attached, read off the RECORD's text: `bodyText` above
	 * has the `<operator-skills>` block stripped, so the painted string no longer
	 * says which tokens fired. A legacy seal paints its own `seal.token` in the
	 * same ink, so it passes none - one ink per token, never two.
	 */
	const attachedSkills = useMemo(
		() => (seal ? [] : skillBlockNames(record.text)),
		[seal, record.text],
	);
	const instructionsLabel = t("ui.chat.skill_invocation.instructions_label");
	/*
	 * U2: the transcript is BOTTOM-ANCHORED, so opening the last row's body grows
	 * it upward and used to carry the row's own trigger off the top of the
	 * viewport (measured: y 366 -> -4563 on a 1,149px body). The reader was left
	 * reading the END of the instructions with focus on an invisible control.
	 * `block: "nearest"` is the smallest correction that puts the header back
	 * where it was pressed - already-visible triggers do not move at all - and it
	 * runs after the commit, because the body is what moved the row.
	 */
	const sealAnchor = useRef<HTMLDivElement>(null);
	const holdSealTrigger = () => {
		requestAnimationFrame(() => {
			sealAnchor.current
				?.querySelector("button")
				?.scrollIntoView({ block: "nearest" });
		});
	};
	/*
	 * The turn's PICTURES, by the media array's shared predicate (`isPictureRef`):
	 * this block draws `<img>` frames only, and a video ref must not be handed to
	 * one (it would fail decode into a false "unavailable" receipt — the
	 * reducer's F2 rule). A user row's media are image blocks by construction
	 * today; the filter states the seat's contract rather than relying on that.
	 * The video player's seat is the card's done body.
	 */
	const pictures = record.images.filter(isPictureRef);
	const hasBubble = Boolean(
		seal || inlineMarkdown.trim() || inlineQuotes.length,
	);
	const turnFocus =
		"group-focus-visible:outline-2 group-focus-visible:outline-accent group-focus-visible:outline-offset-2";
	/*
	 * D2's eight-line clamp. The CAP is a class applied whenever the turn is
	 * collapsed, from the first paint, so a long turn's first painted height IS
	 * its settled height; `user-turn-clamp.ts` records why the first build, which
	 * capped only after measuring an uncapped box, never clamped anything.
	 *
	 * What is measured is only whether the `Show more` control EXISTS: a turn that
	 * fits under the cap must not grow a control that reveals nothing. The answer
	 * compares the content's height to the cap's constant, so it is the same
	 * collapsed or expanded (a turn remounted expanded keeps its `Show less`).
	 */
	const [expanded, setExpanded] = useTranscriptViewBoolean(record.id);
	// The reader may have left with only the disclosure in view. Without it
	// this row ends above the viewport when restoreReader writes, so both
	// Blink and the pager anchor its neighbour through the nested commit.
	// Seed from the restore flag or the last measured clamp at this width so
	// virtualized remounts avoid a double-render and height-mismatch revision.
	const [overflows, setOverflows] = useState(
		() =>
			restoreClamp || (readCachedUserClamp(record.id, inlineMarkdown) ?? false),
	);
	const updateOverflows = useCallback(
		(next: boolean) => {
			writeCachedUserClamp(record.id, inlineMarkdown, next);
			setOverflows(next);
		},
		[record.id, inlineMarkdown],
	);
	const bodyRef = useRef<HTMLDivElement>(null);
	const intrinsicBodyRef = useRef<HTMLDivElement>(null);
	/*
	 * The open-path decision, in the LAYOUT effect so the control is in the first
	 * painted frame (a later answer lands the 34px control one frame late, the
	 * height change the cap exists to avoid). The read falls after the commit's
	 * DOM is complete, so it is answered by the layout the transcript's open pays
	 * anyway; every row's read is in the same commit, and their setStates batch
	 * into one synchronous re-render. `user-turn-clamp.ts` records the observer-only
	 * alternative that was measured and rejected.
	 *
	 * The suppression below is one line rather than a block because biome attaches
	 * an ignore to the NEXT line: a multi-line one leaves the rule unreported and
	 * active, which is how this arrived as a red lint run with the reason already
	 * written above it.
	 *
	 * `remainingContent` is a re-measure TRIGGER, not a value this body reads. A
	 * turn whose text changes under the same row id - a streamed answer, a re-render
	 * with new prose - has to be asked again whether it now overflows, and dropping
	 * the dependency would strand the affordance on the first measurement of the
	 * row's life.
	 */
	useLayoutEffect(() => {
		const el = bodyRef.current;
		if (el) {
			const next = overflowsUserTurnClamp(el.scrollHeight);
			writeCachedUserClamp(record.id, inlineMarkdown, next);
			setOverflows(next);
		}
	}, [inlineMarkdown, record.id]);
	/*
	 * Observe intrinsic content, NOT the clipped viewport: at 174/175px the
	 * control is absent, but later image/font growth leaves the viewport at
	 * 174px and would deliver no resize. The uncapped flow-root includes child
	 * margins in its height, so growth and shrink both invalidate the answer
	 * without a text-prop change or polling on every streamed token.
	 */
	useEffect(() => {
		const content = intrinsicBodyRef.current;
		return hasBubble && content
			? observeUserTurnClamp(content, updateOverflows)
			: undefined;
	}, [hasBubble, updateOverflows]);
	return (
		<MessageContainer
			isUser
			isSmallView={isSmallView}
			className={cn("group flex-col items-end justify-start gap-1")}
		>
			{/*
			 * The turn is a COLUMN - media, the bubble's row, then the action line that
			 * carries the controls and the stamp - and the stamp is a sibling of the
			 * bubble rather than a line inside it.
			 *
			 * `items-end` on the column is what puts the stamp against the BUBBLE's
			 * right edge: the bubble's row is justified to the same edge, so both
			 * resolve to it, while an agent-side row's shared content box (§ 7's one
			 * left rail and one right edge) is not where a reader looks for the time
			 * of their own message. The measure of the bubble, not of the column, is
			 * the thing a user turn reads as - so the stamp measures with it.
			 *
			 * The stamp is OUTSIDE `turnRef` on purpose, and the quote toolkit is
			 * where that matters most: `turnRef` is the element a selection must lie
			 * inside to count as a quote of this turn (the toolkit reads it as its
			 * `bodyText` anchor), so a drag that swept over a time would otherwise
			 * quote it as part of the words. `turnRef` is on the ROW div rather than
			 * on the bubble because the toolkit's own trigger has to sit inside it
			 * too; this column keeps the stamp out of it either way.
			 */}
			{/* Keep media out of both the bubble's intrinsic width and the
				    prose selection. The stamp stays one small gap below either. */}
			{(pictures.length > 0 || Boolean(record.documents?.length)) && (
				<div
					data-user-media=""
					className={cn(
						"flex max-w-full flex-wrap items-end justify-end gap-2 rounded-sm",
						hasBubble ? "mb-1" : turnFocus,
					)}
				>
					{record.documents?.map((document, index, documents) => {
						/*
						 * Judged by position and origin path as well as digest
						 * (QA R5 Q2): an inline `.env` under 768 B has no digest,
						 * and its card offered Open on the real file.
						 */
						const verdict = refusalVerdict(refusedAttachments, {
							messageId: record.id,
							kind: "document",
							position: index,
							count: documents.length,
							digest: document.attachment,
							path: document.path,
						});
						return (
							<SentFileCard
								key={document.id}
								document={document}
								remote={remote}
								placementKnown={placementKnown}
								sessionId={
									scope &&
									!scope.childId &&
									canMaterialiseAttachment(capable, verdict)
										? scope.sessionId
										: null
								}
								refused={verdict === false}
								withheld={verdict === "pending"}
							/>
						);
					})}
					{pictures.map((image, index) => (
						/*
						 * The picture's own handle when the wire carried one (an artifact's
						 * `name`), else the per-message scheme. THE SCHEME KEEPS ITS
						 * PER-MESSAGE SCOPE (UX round 1, U1): a conversation-wide counter
						 * is not available to this render — rows mount and unmount with
						 * the windowed transcript, so a number spanning it would RENUMBER
						 * as the reader scrolls, and an unstable name is worse for a
						 * screen reader than a repeated one. Within a message the
						 * pictures are numbered; across messages the row grouping is the
						 * context, and the picture's own handle discriminates wherever
						 * one travelled with it.
						 */
						<CanonicalImage
							key={image.id}
							image={image}
							size="thumbnail"
							scope={scope}
							label={userImageLabel(image, index, pictures.length)}
							/*
							 * THIS MESSAGE is the group: the reader's own attachments are one
							 * set, so a press walks the pictures of the turn it belongs
							 * to and never the conversation's other screenshots.
							 */
							group={{
								images: pictures,
								index,
								labelFor: userImageLabel,
							}}
							pathActions={userImagePathActions(
								image,
								scope,
								conversationId,
								remote || !placementKnown,
								canMaterialiseAttachment(
									capable,
									refusalVerdict(refusedAttachments, {
										messageId: record.id,
										kind: "image",
										position: index,
										count: pictures.length,
										digest: image.attachment,
									}),
								),
							)}
						/>
					))}
				</div>
			)}
			{hasBubble && (
				<div ref={turnRef} className="group relative flex w-full justify-end">
					<div
						/*
						 * A BLOCK, not a page ground: the bubble's fill is its ONLY
						 * boundary (D10), so on window glass it takes the derived block
						 * veil rather than staying an opaque island (`styles/index.css`,
						 * scoped to canvas coverage - Sidebars only leaves it flat). The
						 * reply quote inside and attachment tiles above stay solid: they are
						 * payload/media, not the block's own fill.
						 */
						data-glass-block=""
						data-user-bubble=""
						className={cn(
							// THE FILL IS THE BOUNDARY, NOT AN OUTLINE (D10).
							//
							// This carried `border-control`, chosen because a border was the
							// only edge the design contract would let this block take - it is
							// the role with the 3:1 floor, and removing the edge looked like
							// losing the one thing that said which speaker was which. Frames
							// say otherwise. The bubble sits on a `canvas` column and takes
							// its own `messageSurface` ground - the role exists because the
							// fill is this block's ONLY boundary (D10), and the shared
							// `surface` step it first took measures as low as ΔE00 2.05
							// (sage) across the palettes, where a fill that close to the
							// canvas reads as no boundary at all - and the block is ALSO an
							// aside by its own width (§D2), narrower than the prose beside
							// it: a fill plus a narrower width is a boundary twice over. The
							// rule on top of them was the third and loudest mark on the
							// quietest object in the transcript, and where `control` is dark
							// it read as an outline drawing rather than as a message.
							// Branding §5's own rule is to remove a border before tightening
							// spacing.
							//
							// The fill's step off the canvas is floored at ΔE00 4.0 by
							// `check-themes` now (the block was "+2.53 to +5.0 L*, median
							// 3.54" when D10 made the fill its boundary, and the low end is
							// the operator's "quite poor on some themes" report); see
							// `messageSurface` in the palette contract for the floor and the
							// arithmetic.
							//
							// `max-w-[85%]` of the 900 column is 765px (§D2), so the block
							// reads as an aside by width and never needs a cap on its TEXT
							// (branding §7 - the block's own width is what caps it). Padding
							// is 12px inline and 10px block; `rounded-frame` is the ramp's
							// 10px step, unchanged.
							"relative rounded-frame bg-message-surface text-ink break-words",
							/*
							 * THE MESSAGE'S OWN FOCUS RING. The focusable row wrapper suppresses
							 * its full-width outline; this box draws the same 2px accent ring the
							 * app's focus grammar uses, around the bubble the reader focused
							 * (operator report on the first after-frame: the ring was a
							 * full-width green rectangle over empty gutter).
							 */
							turnFocus,
							isSmallView
								? "max-w-[92%] px-3 py-2.5"
								: "max-w-[85%] px-3 py-2.5",
						)}
					>
						{/*
						 * The bubble's body takes no measure class any more: its prose used to be
						 * centre-constrained at 62ch inside a card that a reply quote or a wide
						 * attachment had widened (the operator report of 2026-09-16), and the card's
						 * own width is the measure now, so there is nothing to opt into.
						 * `markdown.css`'s measure comment carries the report and the numbers, and
						 * the rule that also keeps a cap off the agent's answer.
						 */}
						<div
							ref={bodyRef}
							className={cn(
								"relative",
								/*
								 * Eight lines of `text-body-sm` (14px) at 1.6 is 8 x 22.4 = 179.2px -> 179px (D2);
								 * `USER_TURN_CLAMP_PX` is the same number, pinned equal by
								 * `scripts/user-turn-clamp.test.mjs` (Tailwind needs the literal).
								 *
								 * UNCONDITIONAL while collapsed, never gated on a measurement:
								 * the box paints at its settled height from the first frame. A
								 * turn that fits is shorter than the cap, so the class changes
								 * nothing for it. The clamp is on the turn's PROSE block (quote,
								 * seal, text): a pasted stack trace is one turn and would
								 * otherwise own the pane. Attachments and the control sit
								 * outside it - the control must never be what the cap clips,
								 * and a one-line turn with a screenshot is not a long turn.
								 * The hidden text stays in the DOM, so selection, copy and
								 * quoting reach all of it.
								 */
								!expanded && "max-h-[179px] overflow-hidden",
							)}
							/* Fade only genuinely hidden prose, never the disclosure or
							 * attachments above. An alpha mask dissolves the actual ink
							 * over any theme/window glass; an opaque ground overlay would
							 * paint a false seam on translucent bubbles. The cap remains
							 * unconditional on first commit; the mask changes no geometry. */
							style={
								!expanded && overflows
									? {
											maskImage:
												"linear-gradient(to bottom, black calc(100% - 24px), transparent 100%)",
										}
									: undefined
							}
						>
							<div
								ref={intrinsicBodyRef}
								className="flow-root"
								data-lo-user-turn-intrinsic
							>
								{/* For legacy `$skill` seal rows (`seal.request` carries only the
									    post-`</skill>` request), render any leading quotes as inline
									    chips above the disclosure. Ordinary user turns render their
									    quotes inline inside `MarkdownRenderer` below. */}
								{record.askReply && (
									<div
										className="mb-1.5"
										data-ask-reply={record.askReply.askId}
										dir="auto"
									>
										<QuoteChip
											mode="inline"
											snippet={quoteSnippet(record.askReply.question)}
											fullText={record.askReply.question}
										/>
									</div>
								)}
								{seal && inlineQuotes.length > 0 && (
									<div className="mb-1.5 flex flex-wrap gap-1.5">
										{inlineQuotes.map((quote) => (
											<QuoteChip
												key={quote.index}
												mode="inline"
												snippet={quote.snippet}
												fullText={quote.text}
											/>
										))}
									</div>
								)}
								{/*
								 * THE `$skill` SEAL. Without it this bubble IS the payload: the
								 * header sentence, the `<skill>` tag, the whole SKILL.md body and
								 * the request, painted at reading weight as though the reader had
								 * typed them -- the defect the harness repo's
								 * `docs/design/history-fold-convergence.md` row D8 records.
								 * The typed line is the row; the instructions the model received
								 * are one press away.
								 *
								 * A `Disclosure` rather than a fold of its own, because branding
								 * § 7 allows exactly one expand/collapse idiom app-wide. Its
								 * chevron slot is repainted `text-ink-dim`: the primitive's
								 * `ink-disabled` is the one role exempt from every contrast floor,
								 * while this chevron is the surface's only affordance rather than
								 * chrome beside a trace row.
								 */}
								{seal && (
									/*
									 * `contents` rather than a box: this wrapper carries the anchor U2
									 * scrolls to and must not add a flex item beside the bubble the
									 * disclosure already sits in.
									 */
									<div ref={sealAnchor} className={cn("contents")}>
										<Disclosure
											className={cn("mb-1.5")}
											/*
											 * A NAMED group, because the chevron cannot inherit the trigger's
											 * own `hover:text-ink-muted` - it pins its own ink - so the hover
											 * step has to be keyed to the button (design round 1, D3). Named
											 * rather than bare: an unnamed `group` here would re-key every
											 * `group-hover:` inside this trigger to it.
											 */
											triggerClassName="group/seal"
											chevronClassName="text-ink-dim group-hover/seal:text-ink-muted"
											/*
											 * The trigger's ACCESSIBLE NAME (UX round 1, U3): the summary
											 * is a token and a purpose sentence, so a screen reader read
											 * ~150 characters per pass and never said what the control
											 * opens. The purpose stays visible, and in the `title` behind
											 * the ellipsis, for sighted readers.
											 */
											triggerLabel={t(
												"ui.chat.skill_invocation.trigger_label",
												{
													token: seal.token,
												},
											)}
											onOpenChange={(open) => {
												if (open) holdSealTrigger();
											}}
											summary={
												<span
													className={cn("flex min-w-0 items-center gap-1.5")}
												>
													{/*
													 * The composer's RESOLVED-skill ink, name for name
													 * (`slash-highlight.ts`'s `RUN_INK`): the token a reader
													 * sees on the row is the same object they saw in the box
													 * they typed it in, so the two surfaces cannot drift into
													 * two opinions about what a `$skill` looks like.
													 *
													 * THE CAPTION KEEPS A FLOOR (design round 1, D2): skill
													 * names reach 64 characters, and a `shrink-0` name at
													 * the narrowest window left the purpose showing one
													 * letter and an ellipsis. Both sides ellipsize now
													 * and the purpose holds 8rem, so a long name cannot
													 * eat it.
													 *
													 * A FLOOR ON THE PURPOSE rather than a cap on the
													 * name, and expressed in the spacing scale: a cap of
													 * 60% of the row was this row's first spelling, and it
													 * trips `tool-row.test.mjs`'s arbitrary-width guard -
													 * which exists because an arbitrary cap in THIS file
													 * is what once re-constrained a message column, and
													 * which is right to be the one place that is
													 * enumerated rather than described. A floor binds
													 * only where the defect was measured.
													 */}
													<span
														className={cn(
															"min-w-0 shrink truncate text-token-command slash-run-bold",
														)}
													>
														{seal.token}
													</span>
													{seal.purpose !== null && (
														<>
															<span
																className={cn("shrink-0 text-ink-dim")}
																aria-hidden="true"
															>
																·
															</span>
															{/*
															 * ONE LINE, ELLIPSIZED, the whole sentence in the
															 * native `title` rather than in a popper: this sits
															 * inside every invocation row of a windowed
															 * transcript, which is the cost `reply-preview.tsx`
															 * records for the same choice one block away.
															 */}
															<span
																className={cn(
																	"min-w-32 flex-1 truncate text-ink-muted text-meta",
																)}
																title={seal.purpose}
															>
																{seal.purpose}
															</span>
														</>
													)}
												</span>
											}
										>
											{/*
											 * The same recessed ground the quoted turn above takes, and
											 * the same reason: this block is not the reader's words but
											 * text the app sent on their behalf, and the ground says so
											 * without a rule between the two. `role="group"` + the
											 * trigger's own label ties the panel to the control that
											 * opened it (UX round 1, U3).
											 */}
											<div
												/* biome-ignore lint/a11y/useSemanticElements: a `<fieldset>` is the semantic element for `group` and the wrong one here - there is no form, and its default box and margin would land inside a message bubble that is measured to the pixel. What the role buys is a LABELLING SCOPE, so the panel a press opened announces itself as the instructions the trigger named (the same trade `session-status-strip.tsx` and `mesh-canvas.tsx` record). */
												role="group"
												aria-label={instructionsLabel}
												className={cn("rounded-sm bg-sunken p-2")}
											>
												<div className={cn("mb-1 text-ink-dim text-meta")}>
													{instructionsLabel}
												</div>
												{/*
												 * § 7's DETAIL-BLOCK CAP (design round 1, D1): a real
												 * SKILL.md is 20-160 lines, and an uncapped block grew
												 * until the row pushed itself - and the reader's own
												 * request under it - out of the scroller. The cap is the
												 * trace's own exported number rather than a second one
												 * free to drift from it, and the block scrolls inside
												 * itself.
												 */}
												<div
													/*
													 * The evidence rig's hook: `renderer-driver.mjs`'s
													 * `--scene skill-seal` measures THIS element against § 7's
													 * cap and reads its `scrollHeight` against its
													 * `clientHeight`, which nothing else in the row can
													 * answer.
													 */
													data-lo-skill-body
													className={cn(DETAIL_SECTION_MAX, "overflow-auto")}
												>
													<MarkdownRenderer content={seal.body} />
												</div>
											</div>
										</Disclosure>
									</div>
								)}
								{/*
								 * `credentialCitations`, and only on the user's own turn: this is the only
								 * place in the transcript where a citation is the app's own words rather than
								 * the agent's prose about one. A message sent with a pasted secret reads in the
								 * reader's own voice, so the chip the composer showed must survive the send
								 * (operator report, 2026-09-17: the citation arrived as a wall of technical
								 * text). What the MODEL receives is unchanged — the sentence is still the
								 * message's own text; only how it is drawn changes.
								 */}
								<MarkdownRenderer
									content={seal ? seal.request : inlineMarkdown}
									credentialCitations
									inlineQuotes={seal ? undefined : inlineQuotes}
									inlineQuoteSentinel={seal ? undefined : inlineQuoteSentinel}
									skillNames={attachedSkills}
								/>
							</div>
						</div>
						{overflows && (
							/*
							 * A 30px full-width row INSIDE the bubble, with no divider
							 * (D2, the Raycast idiom): the clamp and its release are one
							 * object, so the release sits on the block's own ground
							 * rather than behind a rule between them. It follows the capped
							 * box rather than living in it, so the cap cannot clip it.
							 */
							<button
								type="button"
								data-lo-user-turn-toggle
								onClick={() => setExpanded((value) => !value)}
								aria-expanded={expanded}
								className={cn(
									"mt-1 h-[30px] w-full text-center text-ink-muted text-meta",
									"hover:text-ink",
								)}
							>
								{expanded
									? t("ui.chat.user_turn.show_less")
									: t("ui.chat.user_turn.show_more")}
							</button>
						)}
					</div>
					{/*
					 * `!link.quoteAvailable` is the one-control rule: when the reader's
					 * highlight lies wholly inside a link, the LINK toolbar is the control
					 * that offers Quote - the operator's ask - and mounting this one too
					 * would paint two strips, both floating over the same highlight, each
					 * offering the same press.
					 */}
					{conversationId &&
						isQuotable(record, plainBody) &&
						!link.quoteAvailable && (
							<QuoteToolkit
								conversationId={conversationId}
								turnRef={turnRef}
								allowQuote={false}
								sideConversation={sideConversation}
							/>
						)}
					{conversationId && link.subject && (
						<LinkToolkit
							conversationId={conversationId}
							turnRef={turnRef}
							subject={link.subject}
							quoteAvailable={link.quoteAvailable}
							onDismiss={link.dismiss}
							sideConversation={sideConversation}
						/>
					)}
				</div>
			)}
			{/*
			 * THE USER TURN'S COPY CONTROL, A ROW UNDER THE MESSAGE THAT TAKES LAYOUT
			 * SPACE (operator, 2026-10-20: "the user message, it should be a row under
			 * the user's message that takes up space").
			 *
			 * MOUNTED FROM THE COLUMN AND NOT FROM INSIDE `turnRef`: that element is a
			 * single flex ROW holding the bubble, and a second flow child inside it
			 * would sit BESIDE the bubble rather than under it. This is the pre-494
			 * placement restored (`git show 494bd38ee7^`), and the review round's B1
			 * is what an in-row mount looks like: the control measures 28px wide in the
			 * bubble's own row. As a child of the `flex-col` column it takes the
			 * column's `gap-1` (4px) under the bubble and the full row's height.
			 *
			 * The row reserves its place at rest and reveals on hover
			 * (`ACTION_ROW_REVEAL_CLASSES`, opacity-only), so the pointer arriving
			 * moves nothing and no geometry changes between the idle and hovered
			 * states - the evidence measures the bubble's and the next row's boxes in
			 * both.
			 *
			 * THE STAMP RIDES THIS LINE AND SITS OUTSIDE THE REVEAL (operator,
			 * 2026-10-20): every user message carries its own absolute time "at the
			 * right of the action line, below the message, which is where `10:16 PM`
			 * already sits", and "the time must not move the icons, and the icons must
			 * not move the time". `ACTION_ROW_REVEAL_CLASSES` is opacity-only and the
			 * icons keep their 32px box (`h-8`) and 4px gaps at rest, so the line's
			 * width is the same before and after the pointer arrives; the wrapper's
			 * `gap-2` between the icons and the stamp is static for the same reason,
			 * and the stamps do not animate. The stamp is a SIBLING of the toolbar,
			 * never inside it, so it is painted at rest and cannot fade with the
			 * icons.
			 *
			 * IT RENDERS FOR EVERY USER MESSAGE WITH A TIME, including one that has no
			 * words of its own (an attachment-only send): the action row is the
			 * quotable gate's, the stamp is the message's.
			 */}
			<span className={cn("flex h-8 items-center gap-2")}>
				{isQuotable(record, plainBody) && (
					<AnswerActionRow
						kind="user"
						bodyText={plainBody}
						revealId={record.id}
						revealAt={record.ts}
						/*
						 * FORK IS OFFERED FROM THE MESSAGE, not only from the sidebar row
						 * (#739): "fork the conversation from this message on". The entry id
						 * is `forkEntryId`'s answer for THIS record - the journal entry a cut
						 * can land at, which is what makes the picker a cut rather than a
						 * whole-conversation copy. `conversationId` is the picker's subject and
						 * is deliberately explicit: this transcript can be rendered for a
						 * conversation that is not the pane's own, and a request must never be
						 * answered with a substituted conversation.
						 *
						 * A transcript mounted with no conversation (the run-details child
						 * reader) passes neither, so the row offers no Fork there.
						 */
						conversationId={conversationId}
						entryId={forkEntryId(record) ?? undefined}
					/>
				)}
				<TurnTimestamp timestamp={record.ts} scope="turn" />
			</span>
			{/*
			 * §F3's LINE, ONE ROW UNDER THE BLOCK IT IS ABOUT.
			 *
			 * The sentence is fixed rather than backend-authored: what the app KNOWS
			 * is that the owner's transcript does not hold this message (or that the
			 * claim is still open), and both cases are the same instruction to the
			 * reader - send it again, or take it back to edit. Nothing on the wire
			 * separates "refused" from "the response was lost" from "the daemon was
			 * gone", so the line states the one fact every one of them shares.
			 *
			 * NO LIVE REGION: the strip owns the connection's one live region and the
			 * composer states the Send gate; a third announcement of one press is the
			 * duplication this round removes, and the two controls are ordinary
			 * buttons the reader reaches by reading the line.
			 *
			 * `data-undelivered` is the rig's address for the line
			 * (`scripts/renderer-driver.mjs`'s `connection-drop` scene reads it), the
			 * same structural-marker rule the row's own archive press follows.
			 */}
			{undelivered !== null && <UndeliveredLine undelivered={undelivered} />}
		</MessageContainer>
	);
});

const AssistantRow = memo(function AssistantRow({
	record,
	scope,
	localImages,
	isSmallView,
	revealOnMount,
	animateStream,
	closesTurn,
	prominentProse = false,
	answerRail,
	responseStamp,
	foot = null,
	closingLineSuppressed = false,
	conversationId,
	sideConversation,
}: {
	record: Extract<TranscriptRecord, { kind: "assistant" }>;
	scope: AttachmentScope | null;
	/** null while the catalogue has not placed this conversation. */
	localImages: boolean | null;
	isSmallView: boolean;
	revealOnMount: boolean;
	animateStream: boolean;
	closesTurn: boolean;
	/**
	 * Whether this row is prominent prose in its turn (the turn's latest visible
	 * prose or prose directly introducing an Ask; see `prominentProseIds`).
	 * Defaults to `false` so standalone mounts keep explicit non-prominent
	 * behavior.
	 */
	prominentProse?: boolean;
	/**
	 * Whether the opt-in rail is on, resolved ONCE for the transcript and handed
	 * down (see `CanonicalTranscript`'s `answerRail`): it is one query answering
	 * one question about one row, so a subscription per assistant row would
	 * N cache reads for it, and a prop keeps every memoised row's identity stable
	 * until the reader actually flips the switch.
	 */
	answerRail: boolean;
	responseStamp: ResponseStamp | undefined;
	/** §E3's foot line data, on the row that closes the turn. */
	foot?: TurnFoot | null;
	/**
	 * A turn bar already summarizes the work. Omit only the duplicate caption:
	 * a message's own clock and actions never move onto that bar.
	 */
	closingLineSuppressed?: boolean;
	conversationId?: string;
	sideConversation?: SideConversationSelectionTarget;
}) {
	/*
	 * A memo row does not re-render for a locale change by itself: its props have
	 * not moved, so without this subscription the row would keep the language it
	 * was first painted in (the same reason `UserRow` above subscribes).
	 */
	useI18nLocale();
	const checklistOwner = useContext(ChecklistContext);
	// Bind assistant-anchored notifications (e.g. historical `completion:*` rows)
	// so they render `<FlagLine>` and auto-read cleanly in view. Check both the
	// record id and durable `sourceEntryId` for live-streamed admitted rows.
	const flagged = useFlaggedItem(record.id, record.sourceEntryId);
	const turnRef = useRef<HTMLDivElement>(null);
	/*
	 * Which link on this turn the toolbar is about, if any. One subject per row,
	 * decided by one hook (`use-link-subject.ts`), for the reason that file gives:
	 * per-link hover state is how two toolbars end up on screen at once.
	 */
	const link = useLinkSubject(turnRef);
	/*
	 * The assistant side of the split `UserRow` documents. Kept on both kinds
	 * rather than only on `user` because the markup is a property of the
	 * PAYLOAD and not of the speaker: the composer's `buildSendPayload` prefixes
	 * it onto whatever the turn carries (the `ask` gate's answer is one such
	 * send), so a model that echoed a quoted prompt would otherwise paint raw
	 * tags at agent-output weight, which § 7 is the most explicit about.
	 *
	 * `parseReplies` reads that markup as a leading run only, which is what makes
	 * this safe for the other half of the same case: an answer that merely
	 * DISCUSSES the wire format - this codebase's own sessions do - keeps its
	 * words instead of having them moved into a "Replying to" block.
	 */
	const { replies, remainingContent } = useMemo(
		() => parseReplies(record.text, { markdown: true }),
		[record.text],
	);
	/*
	 * THE AGENT'S SPOKEN SUMMARY, drawn as its own block at the end of the answer
	 * instead of as a raw `Spoken:` line of prose (voice's design placement C).
	 * Found by the same rule the server speaks it by, so the block is the paragraph
	 * the person heard; `remainingContent` itself - copy, quote, Speak - is
	 * untouched, because the stored message keeps the paragraph.
	 */
	const spoken = useMemo(
		() => splitSpokenSummary(remainingContent, { streaming: record.streaming }),
		[remainingContent, record.streaming],
	);
	const bodyContent = spoken ? spoken.body : remainingContent;
	// Derive this boundary from the actual split, not a search for visible
	// words: a quoted task can have exactly the same label as a new one.
	const bodyStart = record.text.trimEnd().length - remainingContent.length;
	const inserts = useMemo(() => {
		if (!record.inlineUi || record.inlineUi.text !== record.text) return;
		// The wire addresses untrimmed prose. Quotes and surrounding whitespace
		// do not paint in this Markdown container; neither changes the stored text.
		return record.inlineUi.widgets.map(({ offset, span, value }, ordinal) => ({
			offset: Math.max(0, Math.min(offset - bodyStart, bodyContent.length)),
			...(span !== undefined
				? {
						endOffset: Math.max(
							0,
							Math.min(offset + span - bodyStart, bodyContent.length),
						),
					}
				: {}),
			node: (
				<InlineUiHost
					value={value}
					slot={inlineCardSlot(record.id, ordinal)}
					localImages={localImages}
				/>
			),
		}));
	}, [
		record.id,
		record.inlineUi,
		record.text,
		bodyStart,
		bodyContent.length,
		localImages,
	]);
	/*
	 * NO RELEASE POLICY BETWEEN THE RECORD AND THE RENDERER. The streaming
	 * renderer is handed `bodyContent` as received: prose is in the DOM in the
	 * commit the delta arrives in (the session store already
	 * coalesces frames to one commit per animation frame), and the smoothness of
	 * a burst comes from how that text FADES IN (`utils/streaming-ink.ts`:
	 * staggered, opacity only), never from holding it back. A paced reveal used
	 * to sit here (`paced-text.ts`, removed): it kept the screen ~140 ms behind
	 * the received text for the whole life of a stream after its first burst,
	 * measured by the replay bench (`streaming-replay-bench.stories.tsx`). The
	 * operator's call is the reverse trade: latency and tracking the real token
	 * rate win. `scripts/streaming-no-lag.test.mjs` pins it.
	 */
	// A tool-only assistant message has nothing to say; its tool rows carry the
	// turn. `buildRows` already drops it before a wrapper is minted — see
	// `paintsSomething` for why the record still exists at all — and this guard
	// stays as the component's own contract for any other caller.
	if (!paintsSomething(record)) return null;
	const refused = record.stopReason === "refusal" || record.error;
	/*
	 * Whether this answer has words to offer, asked ONCE for the row: the Quote
	 * toolkit above the foot and the foot's own action row are the two consumers
	 * of this derivation, so the same answer cannot be judged quotable in one
	 * place and not in the other - both read `quotable` (agent review round 1,
	 * R1-5: the toolkit used to re-ask `isQuotable` itself, which is the same
	 * call but a second place for the two to drift apart).
	 */
	const quotable = isQuotable(record, remainingContent);
	const final = isFinalResponse(record);
	const hasCaption =
		closesTurn && !closingLineSuppressed && foot && foot.actions > 0;
	const workCaption =
		hasCaption && foot
			? `${foot.durationS !== null ? t("ui.chat.canonical.transcript.worked_for", { duration: formatDuration(foot.durationS) }) : t("ui.chat.canonical.transcript.worked")} · ${t("ui.chat.canonical.fold.count.actions", { count: foot.actions })}`
			: undefined;
	const hasMetaLine = responseStamp !== undefined || hasCaption;
	const gutterActions = quotable && !hasMetaLine;
	const kind = closesTurn ? "answer" : final ? "response" : "commentary";
	const hasInlineUi = Boolean(inserts?.length);
	// Withhold `data-assistant-kind` while streaming so live prose stays at full
	// reading ink with zero flash. Only superseded mid-turn tool commentary
	// steps down to `text-ink-dim`: streaming rows, non-tool handover responses,
	// the turn's latest visible prose and Ask introducers (`prominentProse`),
	// refusals/errors, aborted runs, flagged rows, inline UI widgets, and
	// truncated notices all stay at full reading contrast (`text-ink`).
	const isMutedCommentary =
		!record.streaming &&
		record.callsTools === true &&
		!prominentProse &&
		!refused &&
		record.stopReason !== "aborted" &&
		flagged === null &&
		!hasInlineUi &&
		!record.truncated;
	const settledKind = record.streaming
		? undefined
		: record.callsTools === true
			? "commentary"
			: closesTurn
				? "answer"
				: "response";
	const entryId = forkEntryId(record) ?? undefined;
	return (
		<MessageContainer isUser={false} isSmallView={isSmallView}>
			{/*
			 * No measure class here. The answer takes the full row content box, which
			 * is the box `ToolRow` resolves against, so prose and ledger in one turn
			 * share both edges structurally rather than by agreement.
			 */}
			<div
				ref={turnRef}
				className={cn(
					"relative break-words transition-colors duration-slow ease-out-quart motion-reduce:transition-none",
					isMutedCommentary ? "text-ink-dim" : "text-ink",
					/*
					 * THE NARROW GUTTER BAND (design round 1, D2; UX U2). Below the wide
					 * breakpoint the action overlay sits INSIDE the column's trailing
					 * edge, over the prose - the designer measured it covering text at the
					 * app's 800px minimum. Reserving 40px here (28px bare Copy target +
					 * 12px clearance) makes the prose wrap BEFORE the control instead of
					 * under it; at >=900 the overlay moves out into the `-end-10` gutter
					 * and the padding returns to zero, so the wide layout is unchanged.
					 * A horizontal band only: no reserved ROW, no pill, no smaller target.
					 */
					gutterActions && "pe-10 @min-[900px]/chatcol:pe-0",
					/*
					 * THE ANSWER'S FOCUS RING, moved off the full-width row wrapper for the
					 * user bubble's reason: focus is drawn around the content the reader
					 * focused, not around the row's empty trailing edge. `rounded-sm` keeps
					 * the corners on the same ramp as the row's other marks.
					 */
					"group-focus-visible:rounded-sm group-focus-visible:outline-2 group-focus-visible:outline-accent group-focus-visible:outline-offset-2",
					/*
					 * THE ANSWER'S OWN MARK (issue #665), now an OPT-IN: the backend key
					 * `display.turn_answer_rail`, default off (operator report, 2026-09-30:
					 * the 2px always-on rule "looks ugly" and "cramped"). `closesTurn` is
					 * the segments module's election, so a post-dispose status reply never
					 * wears it. The classes, and why the prose box never moves between on
					 * and off, are `turnAnswerMarkClass`'s. `data-turn-answer` below is
					 * the hook rigs and tests read instead of a class name, and it is set
					 * from the election alone so it does not depend on the setting.
					 */
					turnAnswerMarkClass(closesTurn, answerRail),
				)}
				data-lo-assistant-prose=""
				data-lo-muted-commentary={isMutedCommentary ? "true" : undefined}
				data-assistant-kind={settledKind}
				data-lo-refused={refused || undefined}
				data-turn-answer={closesTurn || undefined}
				aria-busy={record.streaming || undefined}
				data-lo-streaming={record.streaming || undefined}
				data-lo-truncated={record.truncated || undefined}
			>
				{replies.length > 0 && <ReplyPreview replies={replies} />}
				{/*
				 * AN HONEST ROW FOR A MESSAGE THIS VIEWER ONLY PARTLY RECEIVED.
				 *
				 * `truncated` is set by the reducer when the row's text is real but not
				 * whole — a turn joined mid-stream, or a row that survived a receipt gap
				 * that may have swallowed deltas. It used to be silent: the row painted
				 * the chunk it held as if it were the answer, which is what "the message
				 * starts mid-sentence" looks like on screen. The mark says what is
				 * missing instead of inventing text, and it clears itself the moment
				 * `message_end` (or a durable row) states the whole answer.
				 *
				 * ONE SENTENCE PER STATE, because one sentence is not true of both (design
				 * round 1, D2; corroborated live by QA round 1's Q2). The join case really
				 * is missing a prefix and has nothing on screen under the caption; a row
				 * that lost continuity across a gap holds its OWN earlier text on screen,
				 * so a caption there naming a missing prefix would deny the text directly
				 * beneath it — and would be false whenever the withheld frame was one this
				 * viewer had already applied. That state claims only what the app knows:
				 * the receipt broke while this row was being written, so part of the
				 * answer MAY be missing.
				 *
				 * A caption in the meta register rather than a glyph, and placed ABOVE the
				 * prose because that is the side the missing text is on — the same quiet
				 * treatment `Stopped before finishing` gets below. Its distance to the
				 * chunk is 4px while the row itself takes the `mark` gap tier above it
				 * (`transcript-rows.ts`), which is what attaches the line to THIS row
				 * rather than to the answer above it (design round 1, D1).
				 */}
				{record.truncated && (
					<p className={cn("mb-1 text-ink-dim text-meta")}>
						{record.truncated === "prefix"
							? t("ui.chat.canonical.transcript.earlier_text_offscreen")
							: t("ui.chat.canonical.transcript.answer_may_be_missing")}
					</p>
				)}
				{/*
				 * A STREAMING ROW RENDERS INCREMENTALLY; A SETTLED ROW RENDERS WHOLE.
				 *
				 * WHY THE SPLIT, MEASURED. The whole-message renderer re-parses the
				 * entire document on every flush — react-markdown 10.1.0 builds a fresh
				 * processor per render and `MarkdownRenderer`'s own comment records that
				 * there is no memo to miss — so a streaming row pays O(message) per
				 * frame. Measured in this repo's jsdom harness (one flush per 4-char
				 * delta, `scripts/streaming-markdown-parity.test.mjs`'s sibling): summed
				 * commit time over a 3KB/753-flush stream 3.2-4.2s, mean 4.3-5.6ms per
				 * flush; a 6KB/1506-flush stream 10.7-12.2s, mean 7.1-8.1ms per flush,
				 * worst 45-184ms — against a 16.7ms frame budget. The incremental
				 * renderer holds closed blocks memoised and parses only the open
				 * block (optimistically closed): cost is bounded by ONE block and
				 * does NOT grow with the message (`streaming-live-markdown.test.mjs`
				 * counts the renders).
				 *
				 * THE HANDOVER IS THE CORRECTNESS RULE, not a detail: the moment the row
				 * settles, the WHOLE message goes through `MarkdownRenderer` — the same
				 * renderer every settled row has always used — so the final paint is the
				 * authoritative full parse and the streaming path's per-block rendering
				 * can never be what a reader is left with. What the incremental path
				 * shows mid-flight is the parsed closed blocks plus the open block,
				 * parsed with its missing closers supplied (`markdown-remend.ts`), in
				 * the same component at the same key - so closed blocks never
				 * remount while streaming. On settle the swap to `MarkdownRenderer`
				 * does replace DOM elements (`ChecklistLabel` bridges focused
				 * checkbox focus by `(message_id, index)` across that swap); what
				 * settles is exactly what the full parse makes of the same string.
				 */}
				{!record.streaming &&
				record.error &&
				!inserts?.length &&
				bodyContent ? (
					<TranscriptNotice text={bodyContent} level="error" />
				) : record.streaming && !inserts?.length ? (
					<StreamingMarkdown
						content={bodyContent}
						// A viewer that joined mid-stream or crossed a receipt gap holds
						// partial text (`record.truncated`), so whole-message candidate
						// indices and `source` cannot be derived from `record.text`.
						// Otherwise `sourceEntryId ?? id` is the durable `message.id`
						// (journal entry id == message.id), stable from stream to settle.
						checklistMessageId={
							checklistOwner && !record.truncated
								? (record.sourceEntryId ?? record.id)
								: undefined
						}
						checklistSource={record.text}
						checklistStart={bodyStart}
						// A joined stream or a receipt gap cannot certify that its text
						// is a new suffix. It and the authoritative settle both paint now.
						animateInk={animateStream && !record.truncated}
						revealOnMount={revealOnMount}
						className={cn(refused && "[--md-ink:var(--lo-danger)]")}
						styleProps={isSmallView ? ROW_BODY_STYLE_SMALL : ROW_BODY_STYLE}
					/>
				) : (
					<MarkdownRenderer
						content={bodyContent}
						checklistSource={record.text}
						checklistStart={bodyStart}
						checklistMessageId={
							checklistOwner && !record.truncated
								? (record.sourceEntryId ?? record.id)
								: undefined
						}
						className={cn(refused && "[--md-ink:var(--lo-danger)]")}
						styleProps={isSmallView ? ROW_BODY_STYLE_SMALL : ROW_BODY_STYLE}
						// A figure can already own focus and a horizontal scroll position
						// before completion. Once it exists, the one authoritative parse
						// owns its slot through end and durable refresh; no DOM handoff.
						streaming={record.streaming}
						pendingInlineUi={
							record.streaming || record.inferredTurnEnd !== undefined
						}
						localImages={localImages === true && !record.streaming}
						bridgeMentions={localImages === true && !record.truncated}
						linkify={!record.streaming}
						inserts={inserts}
						// A new message's identity for the link evidence's one re-check,
						// so a report worded exactly like an earlier message still
						// re-asks its cached negatives (`claimFirstScan`, review R3-3b).
						documentId={record.id}
					/>
				)}
				{final && record.images && (
					<div className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(min(100%,10rem),1fr))] items-start gap-3">
						{record.images.map((image, index, images) => {
							const label = pictureLabel(image, index, images.length);
							return (
								<figure
									key={image.id}
									className="flex min-w-0 max-w-full flex-col justify-self-start gap-1 only:col-span-full"
								>
									<CanonicalImage
										image={image}
										scope={scope}
										label={label}
										group={{ images, index, labelFor: pictureLabel }}
									/>
									{/* A long caption wraps to its photo, never the reverse. */}
									<figcaption
										title={label}
										className="line-clamp-2 w-0 min-w-full text-body-sm text-ink-muted [overflow-wrap:anywhere]"
									>
										<bdi>{label}</bdi>
									</figcaption>
								</figure>
							);
						})}
					</div>
				)}
				{spoken && !spoken.held ? (
					<SpokenSummaryBlock
						sessionId={conversationId}
						messageId={record.id}
						summary={spoken.summary}
						streaming={record.streaming}
						isSmallView={isSmallView}
					/>
				) : (
					!record.streaming && (
						<SpokenReplyNote
							sessionId={conversationId}
							messageId={record.id}
							what={bodyContent}
							isSmallView={isSmallView}
						/>
					)
				)}
				{record.stopReason === "aborted" && (
					<p className="mt-1 text-ink-dim text-meta">
						{t("ui.chat.canonical.transcript.stopped_before_finishing")}
					</p>
				)}
				{/*
				 * `!link.quoteAvailable`: the same one-control rule the user row
				 * documents - when a link owns the highlight, the link toolbar carries
				 * Quote and this control stays off screen.
				 */}
				{conversationId && quotable && !link.quoteAvailable && (
					<QuoteToolkit
						conversationId={conversationId}
						turnRef={turnRef}
						sideConversation={sideConversation}
					/>
				)}
				{conversationId && link.subject && (
					<LinkToolkit
						conversationId={conversationId}
						turnRef={turnRef}
						subject={link.subject}
						quoteAvailable={link.quoteAvailable}
						onDismiss={link.dismiss}
						sideConversation={sideConversation}
					/>
				)}
			</div>
			{/* Outside turnRef so no clock or caption can enter a quoted selection.
			 * This line only exists for actual metadata: the direct action buttons
			 * sit beside it but have no say in its height. */}
			{hasMetaLine ? (
				<div
					data-lo-response-footer=""
					className="mt-1 flex min-w-0 items-center gap-2 text-meta"
				>
					{workCaption && (
						<span className="min-w-0 truncate text-ink-dim" title={workCaption}>
							{workCaption}
						</span>
					)}
					<span className="ms-auto flex min-w-0 items-center gap-2">
						{quotable && (
							<AnswerActionRow
								compact="line"
								kind={kind}
								bodyText={remainingContent}
								agentId={conversationId}
								speechId={record.id}
								hasSpokenSummary={Boolean(spoken && !spoken.held)}
								revealId={closesTurn ? record.id : undefined}
								revealAt={record.ts}
								conversationId={conversationId}
								entryId={entryId}
							/>
						)}
						{responseStamp && (
							<TurnTimestamp
								timestamp={record.ts}
								scope="answer"
								className={cn(
									"min-w-0 shrink truncate",
									// Only borrow the reveal when the adjacent buttons
									// provide a keyboard path to this same footer.
									responseStamp === "reveal" &&
										quotable &&
										!hasInlineUi &&
										!refused &&
										ACTION_ROW_REVEAL_CLASSES,
								)}
							/>
						)}
					</span>
				</div>
			) : gutterActions ? (
				<AnswerActionRow
					overlay={kind === "commentary"}
					compact={kind === "commentary" ? undefined : "menu"}
					overlayClassName="@min-[900px]/chatcol:-end-10"
					kind={kind}
					bodyText={remainingContent}
					agentId={conversationId}
					speechId={record.id}
					hasSpokenSummary={Boolean(spoken && !spoken.held)}
					conversationId={conversationId}
					entryId={entryId}
					answerTimestamp={final ? responseStampTime(record.ts) : undefined}
				/>
			) : null}
			{flagged !== null && (
				<div className="mt-1">
					<FlagLine item={flagged} />
				</div>
			)}
		</MessageContainer>
	);
});

/**
 * Whether the tool row's summary is a sentence the CATALOGUE wrote (`never sent`,
 * `composing`, `queued`) rather than text built from the call's arguments.
 *
 * The row needs the distinction to pick the summary's direction: arguments are
 * machine voice (paths, commands) and stay left-to-right in every locale, a keyed
 * sentence follows the locale's own direction (design review round 1, D1). It is
 * ONE predicate shared with `toolRecordSummary`, so the words and the direction
 * they are painted in cannot drift apart.
 */
function toolRecordStatusKind(
	record: Extract<TranscriptRecord, { kind: "tool" }>,
): "never_sent" | "composing" | "queued" | null {
	if (record.neverSent === true || Boolean(record.notRunReason))
		return "never_sent";
	if (record.phase === "composing") return "composing";
	if (record.phase === "queued") return "queued";
	return null;
}

/**
 * The row's own summary text — the object column before the row's bare-name drop.
 *
 * Shared with the trace fold's live clause (wired as `summaryOf` in the fold's
 * memo below): a collapsed group names the running call with the row's OWN words
 * rather than a second guess at them, and the composing/queued/never-sent
 * branches are exactly where a second guess would drift.
 *
 * `never sent` covers BOTH ways a call reaches no tool — the harness's verdict
 * (`notRunReason`) and a turn that died while the call was still being dictated
 * or waiting to run. The TUI states the two the same way (`mark_not_run`'s
 * summary; `mark_interrupted` keeps the compose facts for a card that was
 * composing or queued), which is why both read `never sent · N composed` rather
 * than only where a verdict happened to arrive.
 */
function toolRecordSummary(
	record: Extract<TranscriptRecord, { kind: "tool" }>,
): string {
	const kind = toolRecordStatusKind(record);
	const composing = kind === "composing";
	const queued = kind === "queued";
	if (kind === "never_sent")
		// `never sent`, not `failed`: the call produced no result to fail, and the
		// size is the record of how far the model got before nothing would receive
		// it (`ToolCard.mark_not_run`). An empty payload is named rather than
		// rendered as `0 B`, which would claim a measurement.
		return record.argumentBytes
			? t("ui.chat.canonical.tool.never_sent_composed", {
					size: formatBytes(record.argumentBytes),
				})
			: t("ui.chat.canonical.tool.never_sent_empty");
	/*
	 * Whole-line messages, sized and empty, for the same reason `never sent`
	 * above has two: the separator and the size sit INSIDE the message so a
	 * language can order them its own way, and no English fragment is glued
	 * on here. Resolved per call (the row and the fold both re-render on a
	 * locale change), never at module load.
	 */
	if (composing)
		return record.argumentBytes
			? t("ui.chat.canonical.tool.composing_sized", {
					size: formatBytes(record.argumentBytes),
				})
			: t("ui.chat.canonical.tool.composing_empty");
	if (queued)
		// Dictation is over and the call has not started: the byte count stays
		// (it is how far the model got), and the status word stops claiming work
		// the model finished writing.
		return record.argumentBytes
			? t("ui.chat.canonical.tool.queued_sized", {
					size: formatBytes(record.argumentBytes),
				})
			: t("ui.chat.canonical.tool.queued_empty");
	return summaryFromArgs(record.toolName, record.args);
}

/**
 * The delivery sentence a `send` expansion opens its result section with.
 *
 * WHY THE EXPANSION NEEDS A SECOND VOICE (UX round 1, U1/U4). The result body is
 * the core's own line, written for a model: it prints the pid, the message id, an
 * attempt count, and - for the fourth state - the agent API call that would check
 * the peer (`sessions(op="peek", …)`). A human who expanded the row to find out
 * what to do got one `whitespace-pre` line clipped by the box's right edge, with
 * the actionable half behind a horizontal scroll and no scrollbar drawn at rest
 * (measured: 811px of the mailbox sentence, 1423px of the `unconfirmed` one).
 *
 * So the instruction is said again, in the reader's own terms and in a box that
 * wraps (`SEND_DELIVERY_NOTE`), above the machine line rather than instead of it:
 * the raw text keeps the ids and the cause, and this keeps the reader from
 * re-sending a message that is already sitting in a peer's mailbox.
 *
 * `null` for `delivered` and for every row with no stated delivery, so a
 * successful send's expansion is exactly the one it always was.
 */
function DeliveryNote({
	state,
	toolName = "",
}: {
	state: SendDeliveryState;
	toolName?: string;
}) {
	const note = deliveryNote(state, toolName);
	if (!note) return null;
	return <span data-delivery-note={state}>{note}</span>;
}

/**
 * The Team Bridge view of a `bridge` record, or `null` for every other tool.
 *
 * A composing or queued row keeps the generic status words (`composing · 1.2
 * KB`), exactly as every other tool: there are no arguments to name yet.
 */
function bridgeRowView(
	record: Extract<TranscriptRecord, { kind: "tool" }>,
	resolver: BridgeLabelResolver | null,
): BridgeRowView | null {
	if (record.toolName.trim().toLowerCase() !== "bridge") return null;
	if (record.phase === "composing" || record.phase === "queued") return null;
	if (record.neverSent === true || record.notRunReason) return null;
	return composeBridgeRowView(
		{
			args: record.args,
			details: record.bridge ?? null,
			label: record.bridgeLabel ?? null,
			output: record.output,
			failed:
				record.phase === "done" &&
				isFailedResult(record.isError, record.delivery),
		},
		resolver,
	);
}

/**
 * A settled `bridge` row's expansion: the shared pane, with this row's
 * delivery note (inbox-only, awaiting acceptance, unconfirmed) as its
 * outcome sentence when the result stated one.
 */
function BridgeDetail({
	record,
	view,
	isError,
}: {
	record: Extract<TranscriptRecord, { kind: "tool" }>;
	view: BridgeRowView;
	isError: boolean;
}) {
	const note = record.delivery
		? deliveryNote(record.delivery, record.toolName)
		: null;
	return (
		<BridgeDetailPane
			view={view}
			isError={isError}
			note={
				note ? <span data-delivery-note={record.delivery}>{note}</span> : null
			}
		/>
	);
}

const ToolRow = memo(function ToolRow({
	record,
	isSmallView,
	scope,
	labelPending = false,
	labelHoldLate = false,
	labelMarked = false,
	stopping = false,
	settledSound = false,
	onInterruptTurn,
	approvalEpoch: _approvalEpoch = null,
}: {
	record: Extract<TranscriptRecord, { kind: "tool" }>;
	isSmallView: boolean;
	scope: AttachmentScope | null;
	/**
	 * The conversation's owner epoch, as a PRIMITIVE (the rows are memoised over
	 * frontend frames). It is the identity a saved-profile card's revert press
	 * answers on; without it the card states the change and offers no press,
	 * because a gate answer with no epoch answers nothing.
	 */
	approvalEpoch?: string | null;
	/** The row's first label read is in flight: hold the stand-in back. */
	labelPending?: boolean;
	/** The held column has outlived `LABEL_HOLD_MARK_MS`. */
	labelHoldLate?: boolean;
	/** A refusal ended this row's hold: the mark stands in the hold's place. */
	labelMarked?: boolean;
	/** The pane's stop is in flight; see `TranscriptRow`'s copy of this prop. */
	stopping?: boolean;
	/** A terminal settlement exists for this call; see `TranscriptRow`'s copy. */
	settledSound?: boolean;
	/** The pane's interrupt press, for the card's Cancel; absent = no control. */
	onInterruptTurn?: () => void;
}) {
	// memo compares props, but a locale change arrives through the locale store.
	// Subscribe here so unchanged tool props cannot retain old-language details.
	useI18nLocale();
	/*
	 * A `notify` CALL THE REEL KNOWS IS ITS FLAG LINE (notifications design
	 * § 17.2): the item's title and read state, and the anchor the in-view
	 * reader measures. Looked up by the call id, which is the item's
	 * `anchor_id`; unknown to the reel (older core, items not loaded, another
	 * tool) means the ordinary row below, exactly as before.
	 */
	const flagged = useFlaggedItem(record.toolCallId);
	const fileAction = useContext(ToolFileCanvas);
	/*
	 * The Team Bridge cache's conversation names, for a `bridge` row whose call
	 * addressed a conversation by id. Called for every row (hooks cannot be
	 * conditional) and cheap when unused: one context read, and a resolver that
	 * reads nothing until a bridge row asks.
	 */
	const resolveConversation = useBridgeConversationNames();
	/*
	 * Unconditional like the hooks above; null for every row but a music call
	 * that registered a detached job (`music-generating-model.ts`).
	 */
	const musicView = useMusicGeneratingView(record.toolName, record.details);
	if (flagged !== null && record.toolName === "notify") {
		return (
			<MessageContainer isUser={false} isSmallView={isSmallView}>
				<FlagLine item={flagged} />
			</MessageContainer>
		);
	}
	/*
	 * THE IMAGE-GEN CARD IS THE ROW for a call in the detection set. It owns
	 * the whole lifecycle - the progress while unsettled, the artifact and its
	 * quiet receipt when settled - so it REPLACES the ledger row and its media
	 * block rather than rendering beside them: two renderings of one call is
	 * the second component § 9 opens with, and a ledger line above a card would
	 * state the call twice. The predicate is the model module's one exported
	 * constant, adjustable in one place when the harness freezes the tool-name
	 * set.
	 */
	/*
	 * THE MUSIC GENERATING CARD IS THE ROW for a music call whose detached job
	 * the chat can follow: the motif, state line and the job's own Cancel at the
	 * call's place, settling in place when the job's `job_result` row lands (that
	 * row keeps painting the finished tracks, unchanged).
	 */
	if (musicView) {
		return (
			<MessageContainer isUser={false} isSmallView={isSmallView}>
				<ConnectedMusicGeneratingCard view={musicView} />
			</MessageContainer>
		);
	}
	if (record.video) {
		return (
			<MessageContainer isUser={false} isSmallView={isSmallView}>
				<VideoResult receipt={record.video} scope={scope} />
			</MessageContainer>
		);
	}
	const outcomeUnconfirmed = record.unconfirmedStart !== undefined;
	const proposal = backgroundProposal(record);
	if (proposal) {
		return (
			<MessageContainer isUser={false} isSmallView={isSmallView}>
				<BackdropAction {...proposal} scope={scope} />
			</MessageContainer>
		);
	}
	if (isPlacesTool(record.toolName) && !outcomeUnconfirmed) {
		const isPlacesRunning = record.phase !== "done";
		const placesSessionId = scope?.sessionId ?? null;
		return (
			<MessageContainer isUser={false} isSmallView={isSmallView}>
				<PlacesCard
					entry={record}
					scope={scope}
					isRunning={isPlacesRunning}
					onCancelPending={
						placesSessionId
							? async (requestId: string) =>
									postLocationCancel(placesSessionId, requestId)
							: undefined
					}
				/>
			</MessageContainer>
		);
	}
	if (isImageGenTool(record.toolName) && !outcomeUnconfirmed) {
		/*
		 * The mount's action rule (R4, contract §4.2): a video call's work is a
		 * detached job this press cannot cancel, so the mount passes no
		 * `onCancel` for it — the panel does not draw a control whose
		 * accessibility hint would be false — while an image call keeps the
		 * pane's interrupt. The rule and its reasons live in
		 * `imageGenCardMountActions`.
		 */
		return (
			<MessageContainer isUser={false} isSmallView={isSmallView}>
				<ImageGenCard
					view={imageGenCardView(record, { stopping, settled: settledSound })}
					scope={scope}
					actions={imageGenCardMountActions(record.toolName, onInterruptTurn)}
				/>
			</MessageContainer>
		);
	}
	// Agent/team/skill management stays an ordinary expandable tool trace. Its
	// receipt is evidence, not an inline approval widget; pending proposals are
	// reviewed in Agents. In particular do not replace a successful create with
	// a dark consent card or infer failed execution from a proposed receipt.
	const running = record.phase !== "done";
	const composing = record.phase === "composing";
	/*
	 * The two terminal compose endings, and why the row needs both.
	 *
	 * A call announced by a compose frame may finish its dictation and then wait
	 * a long while for its turn to start (`queued`), or be told it will never run
	 * at all (`notRunReason`). Neither call ever gets a `tool_execution_start`,
	 * so neither settles from anything else — and the frame that says so is the
	 * harness's own statement, not a guess this view makes. Without the queued
	 * arm the row went on claiming the model was still writing, with a ticking
	 * clock, for as long as the call waited; without the never-run arm it stayed
	 * `composing` for the life of the turn and was then painted as an interrupt.
	 *
	 * Both are the TUI's own states (`ToolCard.mark_queued` / `mark_not_run`) and
	 * the phone's (`queued` / `failed`), so the three surfaces agree on what the
	 * producer said rather than each inventing a reading of it. The copy for both
	 * lives in `toolRecordSummary` below.
	 */
	// Truthiness rather than `!== null`: a record built by hand (a test fixture, a
	// story) carries no `notRunReason` key at all, and `undefined !== null` would
	// paint every one of them as a never-run verdict.
	const notRun = Boolean(record.notRunReason);
	/*
	 * Which never-run rows are INTERRUPTS rather than failures (design round 1,
	 * D1): the interrupted kinds read as the same class the row's status column
	 * and the durable body already use, instead of the danger "Not run" a
	 * planning fault earns.
	 */
	const interruptedNotRun = notRun && isInterruptedFault(record.notRunKind);
	/*
	 * THE AMBER MIDDLE, read from the result's own state - `details.delivery.state`
	 * - and never from its text. A `send` that settled `mailbox` or `unconfirmed`
	 * is neither a success nor a failure: the core leaves `is_error` false for it,
	 * so without this arm the row would print the SILENT SUCCESS over a wake that
	 * was never answered, which is the incident this state model exists to stop
	 * restating. `delivered` and every other tool answer `null` here and keep the
	 * ladder exactly as it was; an unknown or absent state is already `null` by the
	 * time it reaches the record.
	 */
	const partial = deliveryRowOutcome(record.delivery) === "partial";
	const bridge = bridgeRowView(record, resolveConversation);
	const summaryIsCopy = !bridge && toolRecordStatusKind(record) !== null;
	// Do not use the generic scalar scan for a file call without a target:
	// its first scalar may be the entire file or a replacement hunk.
	const fileCall = !summaryIsCopy && isFileTool(record.toolName);
	const filePath = fileCall
		? (fileTarget(record.args) ?? fileTarget(record.details))
		: null;
	const summary = fileCall
		? (filePath ?? "")
		: (bridge?.summary ?? toolRecordSummary(record));
	// Keep the fallback for payload-less rows only. A disclosed result stays
	// in its own pane; desktop never uses stdout as the title for a command.
	const derived =
		!composing && isBareToolName(summary, record.toolName)
			? outputFallbackLine(record.output, labelPending)
			: null;
	/*
	 * The TUI's body-selection case 2 (`_build_content`, tool_card.py:1928-1939):
	 * when a settled, SUCCESSFUL `write`/`edit` reported a diff, the expansion is
	 * the DIFF ALONE. The arguments of a `write` are the whole new file content —
	 * the same change stated a second way — and the output line underneath is
	 * `edited` or `wrote N bytes`, which says nothing the diff does not. The
	 * mobile port drops the same two for the same tools
	 * (mobile/web/src/components/tool-row.tsx:95-96, 179-182).
	 *
	 * The three conditions live in `isDiffBodyRow` so they can be tested: the
	 * tool, the payload, and the call's own state. A row with no diff keeps its
	 * arguments, which is the honest shape for a call that changed nothing
	 * (`_diff_details` omits `diff` entirely when `_line_delta` is zero) and for a
	 * transcript predating `details` on the wire; a row that FAILED keeps them
	 * too, because there the arguments are the only account of what was attempted
	 * and the error only makes sense beside them.
	 */
	const directDiff =
		!notRun && (isDiffBodyRow(record) || isArchiveOnlyDiffRow(record));
	const body = notRun ? (
		/*
		 * The harness's own words, and the whole content of the fact: this call was
		 * announced and then never sent to a tool, and the reason is what stopped it
		 * (`Invalid arguments: arguments are not valid JSON: …`).
		 *
		 * The markup MIRRORS `ToolDetail`'s output section rather than approximating
		 * it, because a body in the trace is a section of machine payload and the two
		 * must read as one idiom: the same sunken box, the same `text-meta` label step
		 * above it (without which the label and the text run together as one
		 * paragraph — design round 1, D3), the same shared height cap, and the same
		 * `whitespace-pre` under an `overflow-auto` box: a verdict is a machine string
		 * with its own columns, and it scrolls sideways rather than reflowing, exactly
		 * as a tool's output does.
		 *
		 * LABELLED `Not run` rather than `Error`, which is the one difference from a
		 * result body and the point of it: the call produced no error RESULT, it
		 * produced no result at all.
		 *
		 * THE INTERRUPTED KINDS ARE NOT FAILURES HERE EITHER (design round 1, D1).
		 * `notRun` is only "parked with a verdict"; WHICH verdict is
		 * `record.notRunKind`, and for `skipped`/`aborted` the verdict is an
		 * interrupt — steering redirected, or the turn was stopped — so the label
		 * names the state (`Interrupted`, the word the row's own sr-only
		 * announcement and the TUI use) in the neutral label ink, with the
		 * harness's reason in body ink. The planning faults (`unknown_tool`,
		 * `invalid_arguments`, ...) ARE the call's own failure and keep the danger
		 * `Not run`, as does a legacy record that states no kind at all.
		 */
		<div
			className={cn(
				// The detail block's own treatment (§E5, D9): `sunken`, radius 10,
				// no border.
				"w-full rounded-md bg-sunken p-3 font-mono text-mono-sm",
			)}
			data-detail-section="not-run"
		>
			<span
				className={cn(
					"mb-1 block text-meta",
					interruptedNotRun ? "text-ink-dim" : "text-danger",
				)}
			>
				{interruptedNotRun
					? t("ui.chat.canonical.transcript.interrupted")
					: t("ui.chat.canonical.transcript.not_run")}
			</span>
			<div className={cn(DETAIL_SECTION_MAX, "overflow-auto")}>
				<pre
					className={cn(
						"whitespace-pre font-mono",
						interruptedNotRun ? "text-ink" : "text-danger",
						// The reason a call did not run quotes the call (review round 1, Q2).
						USER_CONTENT_CLASS,
					)}
				>
					{record.notRunReason}
				</pre>
			</div>
		</div>
	) : directDiff ? (
		<DiffBlock
			// The row is the disclosure. Mount the archive directly even when its
			// first line exceeded the inline budget and no preview survived.
			direct
			diff={record.diff ?? []}
			truncatedRows={record.diffTruncatedRows}
			// The row's own scope (parent, or the child reader's) decides which
			// route pages the archive — the same seam media rows resolve through.
			history={{
				scope,
				callId: record.toolCallId,
				descriptor: record.diffFull ?? null,
			}}
		/>
	) : bridge && !running ? (
		<BridgeDetail
			record={record}
			view={bridge}
			isError={isFailedResult(record.isError, record.delivery)}
		/>
	) : hasDetail(record.args, record.output) ? (
		<ToolDetail
			args={record.args}
			output={record.output}
			/*
			 * THE SAME PREDICATE THE COUNTS USE (QA round 1, Q2). `record.isError`
			 * alone let a producer that set `is_error` on a partial paint an amber row
			 * over an `Error` block - the one place in the row the contradiction the
			 * rest of this change is armoured against would still show.
			 * `isFailedResult` is the expression the fold's failed count, the turn
			 * foot and the failed-row jump already read, so the heading and the counts
			 * cannot disagree about whether a call failed.
			 */
			isError={isFailedResult(record.isError, record.delivery)}
			/*
			 * The durable interrupted row reaches `ToolDetail` (its verdict lives in
			 * `output`, not `notRunReason`, so `notRun` is false for it) and must not
			 * be labelled `Output` — the record's own `stopped` is the same fact the
			 * live arm reads (design round 1, D1).
			 */
			interrupted={record.stopped === true}
			/*
			 * The reader's own sentence for a send that did not plainly succeed; the
			 * machine result stays below it (see `DeliveryNote`).
			 */
			note={
				record.delivery ? (
					<DeliveryNote state={record.delivery} toolName={record.toolName} />
				) : undefined
			}
		/>
	) : undefined;
	/*
	 * The disclosure's body, and nothing else.
	 *
	 * A stamp used to sit at the foot of this section, placed as a sibling of the
	 * body so that it survived the pane's own scrolling. D9 deletes it: the stamp
	 * belongs to the TURN (one line, at the turn's foot), never to a tool group, and
	 * a run of twenty calls therefore stays twenty quiet lines with no clocks. The
	 * rows that expanded by default were the ones carrying the loudest, longest
	 * payloads, so the stamp was appearing on exactly the rows where the ledger's
	 * quiet mattered most.
	 */
	const details = body ? <>{body}</> : undefined;
	/*
	 * The row's PICTURES AND SOUNDS, mounted under the row and OUTSIDE the
	 * disclosure, which is where the TUI mounts them. Hiding a picture behind a
	 * toggle is the complaint being fixed, not a smaller version of it.
	 *
	 * PICTURES are the media array's shared predicate (`isPictureRef`): media
	 * rendered here are `<img>` frames, and a video ref (a future non-card
	 * tool's artifact — today only the card's detection set produces video)
	 * must not be handed to one. The video player's seat is the card's done
	 * body.
	 *
	 * SOUNDS take the same row seat their picture siblings do (the brief's
	 * mount list: "the tool row and the image-gen card's done body"), because a
	 * sound's player has no card to live in when the call that produced it is
	 * NOT in the detection set — a future audio tool outside it must still be
	 * playable from its own row. The two are interleaved in the record's own
	 * order so a call that produced both reads in the order it produced them.
	 */
	const pictures = record.images.filter(isPictureRef);
	const rowMedia = record.images.filter(
		(ref) => isPictureRef(ref) || ref.kind === "audio",
	);
	const media =
		rowMedia.length > 0 ? (
			<div className={cn("mt-1 ms-5 flex flex-col gap-2")}>
				{rowMedia.map((ref, index) =>
					ref.kind === "audio" ? (
						<CanonicalAudio
							key={ref.id}
							audio={ref}
							scope={scope}
							label={toolAudioLabel(ref, index, rowMedia.length)}
						/>
					) : (
						<CanonicalImage
							key={ref.id}
							image={ref}
							scope={scope}
							label={pictureLabel(ref, index, pictures.length)}
							/*
							 * THIS ROW is the group: a tool call's own screenshots are one set (the
							 * reader pressed inside it, so the walk stays inside it), the same
							 * boundary the condensed strip draws when the row's group is collapsed.
							 */
							group={{ images: pictures, index, labelFor: pictureLabel }}
						/>
					),
				)}
			</div>
		) : undefined;
	const computerHandoff =
		record.toolName === "computer" && record.isError && !record.stopped
			? extractComputerPermissionHandoff(record.details)
			: null;
	return (
		<MessageContainer isUser={false} isSmallView={isSmallView}>
			<ToolLedgerRow
				toolName={record.toolName}
				/*
				 * The operation token, so a meta tool's row says what the call DID
				 * (`Listed agents`, `Viewed agent designer`) rather than the one
				 * name-only verb its whole family used to share (`Delegated`, the
				 * operator's report of 2026-09-27). Empty while the arguments are
				 * still being written, which takes the generic verb rather than a
				 * guess.
				 */
				op={toolOp(record.args)}
				intent={record.intent}
				directDiff={directDiff}
				filePath={filePath}
				onOpenFile={
					filePath
						? fileAction?.(filePath, fileTarget(record.details))
						: undefined
				}
				summary={summary}
				/*
				 * Keyed status copy (`composing`, `queued`, `never sent`) follows the
				 * locale's direction; arguments (paths, commands) stay machine voice.
				 * A bridge row's summary is its own text, never this copy.
				 */
				summaryIsCopy={summaryIsCopy}
				summaryFallback={derived}
				summaryHold={
					/*
					 * TWO WAYS THE MARK STANDS (round 4). The hold has outlived
					 * `LABEL_HOLD_MARK_MS` with no answer (design round 2, D6), OR a refusal
					 * ended the row's hold and left the question open - no read in flight, but a
					 * round ending may still name the call, so the output must not be stated in
					 * the meantime. Both render the same glyph, and both give way to the command.
					 */
					labelMarked === true ||
					(labelPending === true && labelHoldLate === true)
				}
				outcome={
					notRun
						? /* The never-run verdict's own class decides which row this is: a
						     steer-skip or a stop is an interrupt (the same two kinds the
						     end events carry), and every other verdict is the failure it
						     was. A record with no kind keeps the not-run state - the legacy
						     and hand-built shape. */
							isInterruptedFault(record.notRunKind)
							? "interrupted"
							: "not-run"
						: record.captureOnly || outcomeUnconfirmed
							? /* A capture or a last-seen call without a result is only a
							     receipt. Paint neither a success nor a failure claim. */
								"receipt"
							: running
								? "running"
								: partial
									? "partial"
									: record.isError
										? "error"
										: record.stopped
											? "interrupted"
											: "success"
				}
				deliveryState={record.delivery}
				settledVerb={bridge?.failedVerb ?? null}
				failureWord={bridge?.failureWord ?? null}
				durationS={record.durationS}
				startedAt={record.startedAt}
				added={record.added}
				removed={record.removed}
				details={details}
				media={media}
			/>
			{computerHandoff ? (
				<div className="mt-2 ms-5 max-w-xl min-w-0">
					<ComputerPermissionHandoffCard
						taskLabel={computerHandoff.taskLabel}
						actionLabel={computerHandoff.actionLabel}
						reason={computerHandoff.reason}
						requiredPermissions={computerHandoff.requiredPermissions}
						initialMissingPermissions={computerHandoff.missingPermissions}
					/>
				</div>
			) : null}
		</MessageContainer>
	);
});

// Echo only an actual retry instruction, not adjacent diagnostic prose. The
// full text (including any provider-specific conditions) stays in the details.
const RETRY_DELAY =
	/\b(?:please )?(?:try again|retry) in \d+(?:\.\d+)?\s*(?:seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b\.?/i;
const NETWORK_RETRY = /^(?:please )?try sending the message again\.?$/i;

function resetRelativeTime(
	resetsAtMs: number | null | undefined,
	now: number,
): string | null {
	if (typeof resetsAtMs !== "number" || !Number.isFinite(resetsAtMs))
		return null;
	const remainingMs = resetsAtMs - now;
	if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null;
	// Round to the nearest natural unit, never rounding a future reset down to zero.
	const seconds = Math.max(1, Math.round(remainingMs / 1000));
	if (seconds < 60) return formatRelativeTime(seconds, "second");
	const minutes = Math.max(1, Math.round(remainingMs / 60_000));
	if (minutes < 60) return formatRelativeTime(minutes, "minute");
	const hours = Math.max(1, Math.round(remainingMs / 3_600_000));
	if (hours < 24) return formatRelativeTime(hours, "hour");
	const days = Math.max(1, Math.round(remainingMs / 86_400_000));
	return formatRelativeTime(days, "day");
}

function providerLimitSummary(
	evidence: ProviderLimitEvidence | undefined,
): string | null {
	// Records can be constructed outside the reducer; never let a bypassed or
	// malformed object turn an uncertain diagnostic into a definite claim.
	if (!isDefiniteProviderLimitEvidence(evidence)) return null;
	if (evidence.source === "cached" && evidence.kind === "subscription") {
		const time = resetRelativeTime(evidence.resets_at_ms, Date.now());
		return time
			? t("ui.chat.canonical.notice.subscription_limit_reset", { time })
			: t("ui.chat.canonical.notice.subscription_limit");
	}
	if (evidence.source === "incident" && evidence.kind === "balance") {
		return t("ui.chat.canonical.notice.out_of_credits", {
			brand: evidence.brand,
		});
	}
	// Radient keeps its existing account-specific classifier and guidance.
	return null;
}

/** Present the entire first line of an error in prose. Only additional lines
 * are a disclosure, unless a specific, actionable summary (quota or a broken
 * watch) already explains the problem. Then the entire diagnostic is detail. */
function TranscriptNotice({
	text,
	level,
	provider,
	providerFailure,
	providerLimit,
	category,
	detail,
	label,
	sourceText,
	connect = false,
	suppressProviderActions = false,
}: {
	text: string;
	level: "info" | "warning" | "error";
	provider?: string | null;
	providerFailure?: ProviderFailureDetails | null;
	providerLimit?: ProviderLimitEvidence;
	category?: string | null;
	detail?: string | null;
	label?: string;
	sourceText?: string;
	connect?: boolean;
	suppressProviderActions?: boolean;
}) {
	const { headline, rest } = splitFirstLine(text);
	const incident = {
		text: sourceText ?? text,
		headline,
		provider,
		category,
		providerFailure,
	};
	// A quoted message or a monitor's diff isn't a provider failure. This path
	// only classifies actual failures and explicitly flagged warnings.
	const allowProviderFailure =
		level !== "info" && !label && !suppressProviderActions && !connect;
	const action = allowProviderFailure ? providerErrorGuidance(incident) : null;
	const canSwitchModel =
		allowProviderFailure && canSwitchModelOnNotice(incident);
	const failure = action && providerFailureClass(incident);
	const quota = failure === "quota" || failure === "rate-limit";
	const instruction = (rest ?? detail)?.split("\n", 1)[0].trim();
	const advice = quota
		? (RETRY_DELAY.exec(headline)?.[0] ??
			RETRY_DELAY.exec(instruction ?? "")?.[0])
		: category === "network" && instruction && NETWORK_RETRY.test(instruction)
			? instruction
			: null;
	// Radient's established wording wins before any generic metadata summary.
	const wording = action && radientOutOfCreditsWording(incident);
	const limitFailure =
		failure === "quota" || failure === "rate-limit" || failure === "billing";
	const matchingProviderLimit =
		providerLimit &&
		`${providerLimit.provider}/${providerLimit.model_id}` === (provider ?? "")
			? providerLimit
			: undefined;
	const limitSummary =
		action && limitFailure && !wording
			? providerLimitSummary(matchingProviderLimit)
			: null;
	const summarized = quota || !!label || !!limitSummary;
	const tail = [summarized ? text : rest, detail].filter(Boolean).join("\n");
	const heading =
		label ??
		(limitSummary && failure !== "rate-limit"
			? limitSummary
			: failure === "quota"
				? t("ui.chat.canonical.notice.quota")
				: level === "warning"
					? t("ui.chat.canonical.notice.warning")
					: level === "error"
						? t("ui.chat.error_block.heading")
						: null);
	return (
		<>
			<TraceLine
				verbOverride={heading ?? headline}
				object={provider ?? undefined}
				narration={
					failure === "rate-limit"
						? (wording?.headline ??
							limitSummary ??
							t("ui.chat.canonical.notice.rate_limit"))
						: heading && !summarized
							? (wording?.headline ?? headline)
							: undefined
				}
				failed={level === "error"}
				warning={level === "warning"}
				wrap
				details={
					tail ? (
						<p className="whitespace-pre-wrap break-words text-body-sm text-ink-muted">
							<bdi dir="auto">{tail}</bdi>
						</p>
					) : undefined
				}
			/>
			{advice ? (
				<p className="text-body-sm text-ink-muted">
					<bdi dir="auto">{advice}</bdi>
				</p>
			) : null}
			{connect ? (
				<div className="mt-1">
					<Button
						variant="secondary"
						size="sm"
						onClick={() => useConnectProviderStore.getState().openConnect()}
					>
						{t("ui.chat.canonical.transcript.connect_provider")}
					</Button>
				</div>
			) : null}
			{action && radientOutOfCredits(incident) ? (
				<RadientCreditsGuidance action={action} switchModel={canSwitchModel} />
			) : action || canSwitchModel ? (
				<ProviderActions
					action={action}
					quota={quota}
					switchModel={canSwitchModel}
				/>
			) : null}
		</>
	);
}

// This is Core's first delivery header, not a search through a watched diff.
// `checks` counts polls, not changes; an unfamiliar header earns no count.
const MONITOR_DELTA =
	/^\(monitor\) '[^\r\n]+' m\d+(?: \(via [^()\r\n]+\))?: (\d+) changes? at \d\d:\d\d — check \d+\b/;

function receiptOutcome(
	record: Extract<TranscriptRecord, { kind: "custom" }>,
): string | null {
	if (record.customType === "monitor_prompt") {
		const count = Number(MONITOR_DELTA.exec(record.text)?.[1]);
		return Number.isSafeInteger(count)
			? t("ui.shared.unified_diff.changes", { count })
			: null;
	}
	if (record.customType !== "job_result") return null;
	// Legacy journals only have the frozen header. Never let a positive
	// fallback mask a failed or cancelled result in either representation.
	const header = jobResultStatus(record.text);
	const status =
		record.jobStatus && record.jobStatus !== "completed"
			? record.jobStatus
			: (header ?? record.jobStatus);
	switch (status) {
		case "completed":
			return t("ui.chat.canonical.turn_summary.completed");
		case "failed":
			return t("ui.chat.run_details.state.failed", { kind: "job" });
		case "cancelled":
			return t("ui.chat.run_details.state.cancelled", { kind: "job" });
		case "paused":
			return t("ui.chat.run_details.state.paused", { kind: "job" });
		default:
			return null;
	}
}

const NoticeRow = memo(function NoticeRow({
	record,
	isSmallView,
	scope,
}: {
	record: Extract<
		TranscriptRecord,
		{ kind: "notice" | "compaction" | "custom" }
	>;
	isSmallView: boolean;
	scope: AttachmentScope | null;
}) {
	useI18nLocale();
	if (record.kind === "custom") {
		// The display sentence can contain a failed registration's provider URL.
		// Only the structured receipt is a player source, even in an open fold.
		if (record.video) {
			return (
				<MessageContainer isUser={false} isSmallView={isSmallView}>
					<VideoResult receipt={record.video} scope={scope} />
				</MessageContainer>
			);
		}
		// A credential transfer notice is one localized line from its structured
		// facts. The model-facing `text` is deliberately not the source: it can
		// carry instructions to the agent, and it is never a provider failure.
		if (record.transferNotice) {
			return (
				<MessageContainer isUser={false} isSmallView={isSmallView}>
					<div
						data-transfer-notice={
							record.transferNotice.saved ? "saved" : "received"
						}
					>
						<TranscriptNotice
							text={transferNoticeText(record.transferNotice)}
							level="info"
							suppressProviderActions
						/>
					</div>
				</MessageContainer>
			);
		}
		// Structured hub and Bridge receipts already have dedicated rows. The
		// remaining receipts include old hub records with no structured payload.
		if (
			isInternalReceipt(record) &&
			record.level !== "error" &&
			!record.monitorAlert &&
			!record.music
		) {
			const outcome = receiptOutcome(record);
			const jobLabel =
				record.customType === "job_result"
					? (record.jobLabel ?? jobResultSenderLabel(record))
					: null;
			const label = jobLabel
				? outcome
					? jobLabel
					: t("ui.chat.canonical.tool_group.message_from", { name: jobLabel })
				: record.customType === "monitor_prompt"
					? t("ui.chat.canonical.segment.label.monitor")
					: record.customType === "job_result"
						? t("ui.chat.canonical.segment.label.job")
						: t("ui.chat.canonical.segment.label.peer");
			// relayRow may clip or join lines, and its `detail` is the *whole*
			// payload when present. Never prepend a second copy of its headline.
			// Older records can instead carry an independent supporting paragraph.
			const separateDetail =
				record.detail && record.detail !== record.text ? record.detail : null;
			const body = separateDetail
				? record.headline
				: record.text || record.headline;
			return (
				<MessageContainer isUser={false} isSmallView={isSmallView}>
					<CalmReceiptDisclosure
						label={
							<>
								{jobLabel && outcome ? <bdi dir="auto">{label}</bdi> : label}
								{record.monitorName ? (
									<>
										{" · "}
										<bdi dir="auto">{record.monitorName}</bdi>
									</>
								) : null}
							</>
						}
						status={
							outcome ? (
								<span className="shrink-0">{` · ${outcome}`}</span>
							) : undefined
						}
						title={[label, record.monitorName, outcome]
							.filter(Boolean)
							.join(" · ")}
					>
						{body || separateDetail ? (
							<>
								{body ? (
									<p className="whitespace-pre-wrap break-words text-body-sm text-ink">
										<bdi dir="auto">{body}</bdi>
									</p>
								) : null}
								{separateDetail ? (
									<p className="whitespace-pre-wrap break-words text-body-sm text-ink-muted">
										<bdi dir="auto">{separateDetail}</bdi>
									</p>
								) : null}
							</>
						) : undefined}
					</CalmReceiptDisclosure>
				</MessageContainer>
			);
		}
		// A statement is the message, not its machine type. Relay details may
		// repeat the entire text; split that text only once to avoid a double head.
		const completeDetail = record.detail && record.detail === record.text;
		return (
			<MessageContainer isUser={false} isSmallView={isSmallView}>
				<TranscriptNotice
					text={
						completeDetail || record.monitorAlert
							? record.text
							: record.headline || record.text
					}
					sourceText={record.text}
					detail={completeDetail || record.monitorAlert ? null : record.detail}
					level={record.monitorAlert ? "warning" : record.level}
					label={
						record.monitorAlert
							? t("ui.chat.canonical.notice.monitor_attention")
							: undefined
					}
					provider={record.monitorAlert ? record.monitorName : record.provider}
					providerFailure={
						record.monitorAlert ? undefined : record.providerFailure
					}
					providerLimit={record.providerLimit}
					category={record.category}
					suppressProviderActions={
						record.customType === "job_result" ||
						record.customType === "monitor_prompt"
					}
				/>
				{record.music && <MusicResult receipt={record.music} scope={scope} />}
			</MessageContainer>
		);
	}
	const text = record.kind === "notice" ? noticeText(record) : record.text;
	return (
		<MessageContainer isUser={false} isSmallView={isSmallView}>
			<TranscriptNotice
				text={text}
				level={record.kind === "notice" ? record.level : "info"}
				connect={NO_PROVIDER_NOTICE.test(text)}
				suppressProviderActions={
					record.kind === "compaction" ||
					record.complete === true ||
					record.copy?.id === "compaction_not_run"
				}
			/>
		</MessageContainer>
	);
});

// ------------------------------------------------------------- receipts

/** The body, provenance and thread metadata all stay behind a single
 * disclosure. Never interpret an old transport envelope as message prose. */
const BridgeIncomingRow = memo(function BridgeIncomingRow({
	record,
	isSmallView,
	scope,
	remote = false,
}: {
	record: Extract<TranscriptRecord, { kind: "custom" }>;
	isSmallView: boolean;
	scope: AttachmentScope | null;

	/** Hoisted from `CanonicalTranscriptPane` so bridge rows do not scan `sessions` per write. */
	remote?: boolean;
}) {
	useI18nLocale();
	const receipt = record.bridgeReceipt ?? bridgeReceiptOf({});
	/*
	 * THE BODY READ'S GATE. Core advertises `team_bridge_card_body` when its
	 * entry-keyed display-store read exists; without it the pane keeps today's
	 * sentence and asks nothing. The read is answered by THIS machine's daemon
	 * for a session it hosts, so a child transcript (the parent route refuses
	 * child ids) and a conversation hosted on another device (its journal and
	 * display store live there) keep the old sentence too, rather than rendering
	 * a refusal as if it were the message's state.
	 */
	const bodyCapable = usePassiveDesktopFeature("team_bridge_card_body");
	const sessionId = scope && !scope.childId ? scope.sessionId : null;
	const bodyEnabled = bodyCapable && sessionId !== null && !remote;
	const sender = receipt.sender.name || t("ui.teamBridge.page.title");
	const received = t("ui.chat.bridgeReceipt.received", { sender });
	const target =
		receipt.conversation.label ||
		(receipt.conversation.kind === "dm" ? t("ui.teamBridge.kind.dm") : "");
	const attachments = receipt.attachmentCount
		? t("ui.teamBridge.attachments.in_message", {
				count: receipt.attachmentCount,
			})
		: "";
	// A closed row identifies the sender only. Keep the target, thread and
	// attachment count together in the open pane at every nesting level.
	const thread = receipt.thread ? t("ui.chat.bridgeReceipt.thread_reply") : "";
	const detailPane = (
		<BridgeDetailPane
			isError={false}
			view={{
				headline: [received, target, thread, attachments]
					.filter(Boolean)
					.join(" · "),
				body: null,
				/*
				 * When the read is offered, the body section below owns the
				 * outcome sentence. When it is not (older backend, child or
				 * remote transcript), today's sentence stays in this slot, above
				 * the provenance line, so that pane is unchanged (review R3).
				 */
				outcome: bodyEnabled ? null : t("ui.chat.bridgeReceipt.unavailable"),
				internals: [],
				raw: record.text,
			}}
		>
			<div className="flex flex-wrap items-center justify-between gap-2 text-ink-dim text-meta">
				<p data-bridge-provenance="">{t("ui.chat.bridgeReceipt.provenance")}</p>
				{Number.isFinite(record.ts) ? (
					<time dateTime={new Date(record.ts).toISOString()}>
						{formatDateTime(record.ts, {
							year: "numeric",
							month: "short",
							day: "numeric",
							hour: "numeric",
							minute: "2-digit",
						})}
					</time>
				) : null}
			</div>
			{/*
			 * Under the provenance line on purpose: the label is what frames
			 * the text that follows as someone else's untrusted words.
			 */}
			{bodyEnabled ? (
				<BridgeCardBodySection
					sessionId={sessionId}
					entryId={record.id}
					enabled
				/>
			) : null}
		</BridgeDetailPane>
	);
	const images = (record.images ?? [])
		.filter(isPictureRef)
		.map((image) => (
			<CanonicalImage
				key={image.id}
				image={image}
				scope={scope}
				label={
					image.name ?? t("ui.teamBridge.attachments.in_message", { count: 1 })
				}
			/>
		));
	return (
		<MessageContainer isUser={false} isSmallView={isSmallView}>
			<CalmReceiptDisclosure
				label={t("ui.chat.canonical.tool_group.message_from", {
					name: sender,
				})}
			>
				{detailPane}
			</CalmReceiptDisclosure>
			{images.length > 0 ? (
				<div className={cn("mt-2 flex flex-wrap gap-2")}>{images}</div>
			) : null}
		</MessageContainer>
	);
});

const HubRow = memo(function HubRow({
	record,
	isSmallView,
	scope,
}: {
	record: Extract<TranscriptRecord, { kind: "custom" }>;
	isSmallView: boolean;
	scope: AttachmentScope | null;
}) {
	useI18nLocale();
	const receipt = record.receipt;
	if (!receipt)
		return (
			<NoticeRow record={record} isSmallView={isSmallView} scope={scope} />
		);
	/*
	 * WHO SENT IT, in the reader's words (`docs/SUBAGENT_COMPOSER.md` § 3.2;
	 * agent review round 1, M1): a row the human sent from a composer is "You",
	 * a `to_child` row with no actor is the parent agent's. The identity helper
	 * is pure, so the catalogue words are handed in from here.
	 */
	const identity = hubIdentity(receipt, {
		operator: t("ui.chat.run_details.composer.actor_operator"),
		parent: t("ui.chat.run_details.composer.actor_parent"),
	});
	if (receipt.actor === OPERATOR_ACTOR) {
		/*
		 * THE OPERATOR'S OWN WORDS ARE A USER TURN, NOT A LEDGER RECEIPT. The
		 * row arrives in the hub shape because the core stamps it with the same
		 * marker, but the reader is looking at what THEY typed into the child's
		 * composer a moment ago: it takes the user bubble's own fill, side and
		 * width (`UserRow`), the body in reading weight and the "You" label as a
		 * caption, with none of the agent receipt's disclosure or `hub` glyph.
		 * The quote toolkit, edit and the clamp stay with `UserRow`: a message to
		 * a child cannot be re-sent from the parent's composer.
		 */
		return (
			<MessageContainer isUser isSmallView={isSmallView}>
				<div
					className={cn("flex w-full flex-col items-end gap-1")}
					data-lo-operator-row=""
				>
					<div className="flex w-full justify-end">
						<div
							data-glass-block=""
							className={cn(
								"relative rounded-frame bg-message-surface text-ink break-words",
								isSmallView
									? "max-w-[92%] px-3 py-2.5"
									: "max-w-[85%] px-3 py-2.5",
							)}
						>
							<p
								className={cn("whitespace-pre-wrap text-body-sm leading-[1.6]")}
							>
								{receipt.body}
							</p>
						</div>
					</div>
					<p className={cn("text-meta text-ink-muted")}>
						{identity}
						{/*
						 * The surface the message was sent from (`tui`, `mobile`, `remote`)
						 * as the marker spelled it, and only when it is NOT this app: a
						 * row the reader sent from this very composer needs no origin.
						 */}
						{receipt.surface && receipt.surface !== "desktop"
							? ` · ${receipt.surface}`
							: ""}
					</p>
					{(record.images ?? []).filter(isPictureRef).map((image) => (
						<CanonicalImage
							key={image.id}
							image={image}
							scope={scope}
							label={image.name ?? t("ui.chat.canonical.image_label")}
						/>
					))}
				</div>
			</MessageContainer>
		);
	}
	const detailContent = (
		<>
			<p className={cn("text-body-sm text-ink-muted")}>
				<bdi dir="auto">
					{identity}
					{receipt.direction ? ` · ${receipt.direction}` : ""}
					{/* The surface the operator sent from (`desktop`, `tui`, …): a wire token, shown as the marker spelled it. */}
					{receipt.surface ? ` · ${receipt.surface}` : ""}
					{receipt.jobId && receipt.label
						? ` ${t("ui.chat.canonical.transcript.job_suffix", { id: receipt.jobId })}`
						: ""}
				</bdi>
			</p>
			{Object.values(receipt.sender).some(Boolean) ? (
				<p className={cn("text-body-sm text-ink-muted")}>
					<bdi dir="auto">{peerIdentityLine(receipt.sender)}</bdi>
				</p>
			) : null}
			<p
				className={cn("whitespace-pre-wrap break-words text-body-sm text-ink")}
			>
				<bdi dir="auto">{receipt.body}</bdi>
			</p>
		</>
	);
	const images = (record.images ?? [])
		.filter(isPictureRef)
		.map((image) => (
			<CanonicalImage
				key={image.id}
				image={image}
				scope={scope}
				label={image.name ?? t("ui.chat.canonical.image_label")}
			/>
		));
	const senderName = hubSenderName(receipt, {
		parent: t("ui.chat.run_details.composer.actor_parent"),
	});
	const label = senderName
		? t("ui.chat.canonical.tool_group.message_from", {
				name: senderName,
			})
		: t("ui.chat.canonical.segment.label.peer");
	return (
		<MessageContainer isUser={false} isSmallView={isSmallView}>
			<CalmReceiptDisclosure label={label}>
				{detailContent}
			</CalmReceiptDisclosure>
			{images.length > 0 ? (
				<div className={cn("mt-2 flex flex-wrap gap-2")}>{images}</div>
			) : null}
		</MessageContainer>
	);
});

/** A peer's name alone is static. Only a body or additional identity facts
 * justify a clickable disclosure, whether or not the parent is a group. */
const PeerRow = memo(function PeerRow({
	record,
	isSmallView,
}: {
	record: Extract<TranscriptRecord, { kind: "peer" }>;
	isSmallView: boolean;
}) {
	useI18nLocale();
	const detail = peerHasDetail(record.sender, record.body);
	const { name } = peerName(record.sender);
	const label = name
		? t("ui.chat.canonical.tool_group.message_from", { name })
		: t("ui.chat.canonical.segment.label.peer");
	// A pid-only sender with no body paints only the generic "Peer message"
	// label when collapsed, so keep it expandable to expose `pid <N>`.
	const hasExpandedDetail = detail || Boolean(!name && record.sender.pid);
	return (
		<MessageContainer isUser={false} isSmallView={isSmallView}>
			<CalmReceiptDisclosure label={label}>
				{hasExpandedDetail ? (
					<>
						<p className={cn("text-body-sm text-ink-muted")}>
							<bdi dir="auto">{peerIdentityLine(record.sender)}</bdi>
						</p>
						{record.body ? (
							<p
								className={cn(
									"whitespace-pre-wrap break-words text-body-sm text-ink",
								)}
							>
								<bdi dir="auto">{record.body}</bdi>
							</p>
						) : null}
					</>
				) : undefined}
			</CalmReceiptDisclosure>
		</MessageContainer>
	);
});

const ASK_CARD_BODY = "flex min-w-0 flex-[1_1_16rem] flex-col gap-2";
const ASK_CARD_QUESTION_INSET = "px-3 py-2";

type AskResponse = Extract<TranscriptRecord, { kind: "ask_response" }>;
type AskTimeout = Extract<TranscriptRecord, { kind: "ask_timeout" }>;

type AskCardProps = {
	isSmallView: boolean;
	ownRow?: boolean;
	requestId?: string;
} & (
	| { ask: InlineAsk; onAnswer?: (request: InlineAskReveal) => void }
	| { record: AskResponse | AskTimeout }
);

/** The question keeps its surface and reading weight when its control becomes
 * an answer or times out. The same card paints the queue projection and
 * journal history (`ask_response` and `ask_timeout`). */
const AskCard = memo(function AskCard(props: AskCardProps) {
	useI18nLocale();
	const questionsId = useId();
	const record = "record" in props ? props.record : null;
	const timeoutReceipt = record?.kind === "ask_timeout" ? record : null;
	const responseReceipt =
		record?.kind === "ask_response"
			? record
			: "ask" in props
				? (props.ask.receipt ?? null)
				: null;
	const receipt = timeoutReceipt ?? responseReceipt;
	const journalRecord = record && props.ownRow ? record : null;
	const pending = "ask" in props && !responseReceipt ? props.ask : null;
	const onAnswer = "ask" in props ? props.onAnswer : undefined;
	const timeoutQuestions = timeoutReceipt
		? (timeoutReceipt.questions ?? []).filter(
				(question) => question.question.trim().length > 0,
			)
		: [];
	const questions = timeoutReceipt
		? timeoutQuestions
		: inlineAskQuestions(responseReceipt, pending?.questions);
	const status = !responseReceipt
		? null
		: responseReceipt.status === "late" &&
				"ask" in props &&
				!props.ask.delivered
			? t("ui.chat.ask_queue.late_undelivered")
			: questions.length === 0 || responseReceipt.status !== "answered"
				? askResponseSummary(responseReceipt)
				: null;
	const answers = responseReceipt
		? askPaintableAnswers(questions, responseReceipt.answers)
		: null;
	// Group only the questions this card actually shows. The row owns the rule
	// and padding so an answer reads with its own question, not the next one.
	const grouped = questions.length > 1;
	const bodyClass = grouped ? "min-w-0" : ASK_CARD_BODY;
	const rowsClass = grouped
		? "flex min-w-0 flex-col divide-y divide-hairline"
		: "flex flex-col gap-2";
	const prompts =
		!answers &&
		questions.map((question, index) => {
			const key = question.id || index;
			const prompt = (
				<AskQuestionMarkdown key={key} content={question.question} />
			);
			return grouped ? (
				<div key={key} className={ASK_CARD_QUESTION_INSET}>
					{prompt}
				</div>
			) : (
				prompt
			);
		});
	const body = (
		<div
			className={cn(
				"flex min-w-0 rounded-lg border border-hairline",
				grouped
					? "flex-col"
					: "flex-wrap items-center gap-x-4 gap-y-3 px-3 py-3",
			)}
			data-inline-ask={pending?.target.askId}
			data-ask-receipt={receipt?.kind}
			data-record-id={journalRecord?.id ?? props.requestId}
			data-record-kind={journalRecord?.kind}
			data-ask-request-id={props.requestId}
			data-completion-anchor={journalRecord?.id}
		>
			{grouped && (
				<div
					className={cn(
						"flex items-center gap-1.5 border-hairline border-b text-start text-body-sm font-medium text-ink-muted",
						ASK_CARD_QUESTION_INSET,
					)}
				>
					<MessageCircleQuestion
						className="size-3.5 shrink-0"
						aria-hidden="true"
					/>
					<span className="min-w-0 wrap-anywhere">
						{t("ui.chat.canonical.fold.count.ask", { count: questions.length })}
					</span>
				</div>
			)}
			{timeoutReceipt ? (
				<div className={bodyClass}>
					{questions.length > 0 && <div className={rowsClass}>{prompts}</div>}
					<p
						data-ask-timeout-indicator=""
						className={cn(
							"flex items-start gap-1.5 wrap-anywhere text-start text-body-sm text-ink-muted",
							grouped && "px-3 pb-2",
						)}
					>
						<Clock
							className="mt-[3px] size-3.5 shrink-0 text-warning"
							aria-hidden="true"
						/>
						<span>{askTimeoutSummary(timeoutReceipt)}</span>
					</p>
				</div>
			) : answers ? (
				<div className={bodyClass}>
					{status && (
						<p
							className={cn(
								"wrap-anywhere text-body-sm text-ink-muted",
								grouped && "px-3 pt-2",
							)}
						>
							{status}
						</p>
					)}
					{responseReceipt?.secretLost && (
						<p
							className={cn(
								"text-body-sm text-warning",
								grouped && "px-3 pt-2",
							)}
						>
							{t("ui.chat.canonical.transcript.credential_lost")}
						</p>
					)}
					{questions.length > 0 && (
						<dl className={rowsClass}>
							{questions.map((question) => {
								const cell = answers[question.id] ?? [];
								return (
									<div
										key={question.id}
										className={cn(
											"flex flex-col gap-0.5",
											grouped && ASK_CARD_QUESTION_INSET,
										)}
									>
										<dt>
											<AskQuestionMarkdown content={question.question} />
										</dt>
										<dd
											dir="auto"
											className="whitespace-pre-wrap wrap-anywhere text-start text-body-sm text-ink-muted"
										>
											{cell.length > 0
												? cell.join(", ")
												: t("ui.chat.canonical.transcript.no_answer_given")}
										</dd>
									</div>
								);
							})}
						</dl>
					)}
				</div>
			) : (
				<div className={grouped ? rowsClass : ASK_CARD_BODY} id={questionsId}>
					{prompts}
				</div>
			)}
			{pending && onAnswer && (
				<Button
					type="button"
					variant="outline"
					size="sm"
					className={cn(
						"ms-auto shrink-0 self-end",
						grouped && "me-3 mt-1 mb-3",
					)}
					aria-describedby={questionsId}
					onClick={(event) =>
						onAnswer({ target: pending.target, origin: event.currentTarget })
					}
				>
					{t("ui.notifications.row.answer")}
				</Button>
			)}
		</div>
	);
	return (
		<MessageContainer isUser={false} isSmallView={props.isSmallView}>
			{props.ownRow ? (
				// A projected card owns its wrapper. Keep its menu mounted but
				// inactive until there is an actual journal record to copy.
				<TranscriptCopyMenu
					disabled={!journalRecord}
					getPayload={() => ({
						text: journalRecord ? copyTextForRecord(journalRecord) : "",
						markdown: journalRecord ? copyMarkdownForRecord(journalRecord) : "",
					})}
				>
					{body}
				</TranscriptCopyMenu>
			) : (
				body
			)}
		</MessageContainer>
	);
});

/**
 * A scheduled-wake delivery receipt.
 *
 * The row exists because a wake fires with no user keystroke: before it, a
 * resumed session showed the agent answering a wake with no sign the wake ever
 * fired. The original prompt and clock live together in the expanded body.
 */
const WakeRow = memo(function WakeRow({
	record,
	isSmallView,
}: {
	record: Extract<TranscriptRecord, { kind: "wake" }>;
	isSmallView: boolean;
}) {
	useI18nLocale();
	const headline = wakeReceiptHeadline(record.text);
	const prompt = wakePromptBody(record.text);
	const wakeDate =
		typeof record.ts === "number" && Number.isFinite(record.ts) && record.ts > 0
			? new Date(record.ts)
			: null;
	const validWakeDate =
		wakeDate !== null && !Number.isNaN(wakeDate.getTime()) ? wakeDate : null;
	const fullDateTime = validWakeDate
		? formatCalendarDateTime(validWakeDate)
		: "";
	const hasDetail = Boolean(headline || prompt);
	return (
		<MessageContainer isUser={false} isSmallView={isSmallView}>
			<CalmReceiptDisclosure
				label={
					validWakeDate
						? t("ui.chat.canonical.wake.fired_at", {
								date: formatTime(validWakeDate, {
									hour: "numeric",
									minute: "2-digit",
								}),
							})
						: t("ui.chat.canonical.segment.label.wake")
				}
			>
				{hasDetail ? (
					<>
						{headline || validWakeDate ? (
							<div
								className={cn(
									"flex flex-wrap items-center justify-between gap-2",
								)}
							>
								{headline ? (
									<p className={cn("text-body-sm text-ink-muted")}>
										<bdi dir="ltr">{headline}</bdi>
									</p>
								) : (
									<span />
								)}
								{validWakeDate ? (
									<time
										dateTime={validWakeDate.toISOString()}
										aria-label={t("ui.chat.canonical.wake.fired_at", {
											date: fullDateTime,
										})}
										title={fullDateTime}
										className={cn(
											"shrink-0 text-end text-ink-dim text-meta tabular-nums",
										)}
									>
										<bdi>{fullDateTime}</bdi>
									</time>
								) : null}
							</div>
						) : null}
						{prompt ? (
							<p
								className={cn(
									"whitespace-pre-wrap break-words text-body-sm text-ink",
								)}
							>
								<bdi dir="auto">{prompt}</bdi>
							</p>
						) : null}
					</>
				) : undefined}
			</CalmReceiptDisclosure>
		</MessageContainer>
	);
});
// ---------------------------------------------------------------- list

// Only genuinely stateful markdown constructs (mermaid diagram viewers and
// image elements) hold unmigrated local React state. Plain fenced code blocks,
// escaped `<` characters (`Array<T>`, JSX, `a < b`), and static KaTeX `$$...$$`
// are stateless (there is no `rehype-raw`), so pinning them disabled
// virtualization across coding conversations (`pinned-state-density`).
const STATEFUL_TRANSCRIPT_MARKUP =
	/(?:^|\n)[ \t]*(?:```+|~~~+)[ \t]*mermaid\b|!\[/i;
/** Additive virtualization trigger for short transcripts with very large bodies. */
const TRANSCRIPT_DOM_WINDOW_LARGE_MIN_SLOTS = 12;
const TRANSCRIPT_DOM_WINDOW_LARGE_CHARS = 60_000;
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
/**
 * How long a held arrival (`heldArrivalIds`) may wait for the journal's side proof
 * before it paints at its arrival guess anyway: a bounded hold can delay a row,
 * never hide it.
 */
const HELD_ARRIVAL_MAX_MS = 800;
const statefulMarkupCache = new WeakMap<TranscriptRecord, boolean>();

function recordHasStatefulMarkup(
	record: Extract<TranscriptRecord, { kind: "user" | "assistant" }>,
): boolean {
	if (record.kind === "assistant" && (record.inlineUi || record.images?.length))
		return true;
	const cached = statefulMarkupCache.get(record);
	if (cached !== undefined) return cached;
	const result = STATEFUL_TRANSCRIPT_MARKUP.test(paintedTextOf(record));
	statefulMarkupCache.set(record, result);
	return result;
}

/**
 * True only when a settled row carries unmigrated local interactive/media state
 * that unmounting out of the virtual DOM window would lose. Stateless notices,
 * compaction separators, collapsed segments, and plain settled rows stay free
 * to virtualize.
 */
function recordHasStatefulLocalState(record: TranscriptRecord): boolean {
	switch (record.kind) {
		case "user":
		case "assistant":
			return recordHasStatefulMarkup(record);
		case "ask_response":
		case "ask_timeout":
		case "supplement":
			return true;
		case "tool":
			return (
				record.phase !== "done" ||
				record.images.length > 0 ||
				isMusicGenTool(record.toolName) ||
				isSoundGenTool(record.toolName) ||
				record.toolName === "generate_image" ||
				record.toolName === "generate_video" ||
				record.toolName === "video_status"
			);
		case "custom":
			return Boolean(
				record.music ||
					record.video ||
					record.receipt ||
					(record.level !== "error" && isInternalReceipt(record)),
			);
		default:
			return false;
	}
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

const mountKeyOf = (record: TranscriptRecord): string =>
	record.kind === "tool" || record.kind === "user"
		? (record.mountKey ?? record.id)
		: record.kind === "collapsed_segment"
			? record.firstId
			: record.id;

function isPureAssistantProseDelta(prev: Row, next: Row): boolean {
	if (prev.gap !== next.gap) return false;
	const a = prev.record;
	const b = next.record;
	if (a.kind !== "assistant" || b.kind !== "assistant") return false;
	// Deliberately omit `frame`: live streaming writes a fresh `{ epoch, seq }`
	// object on every token delta, while `foldRuns`/`latchFoldedRuns`/`foldImages`
	// never read `frame` and the patched `{ kind: "row", row }` still receives
	// the new `visible[i]` record with its updated `frame`.
	return (
		a.id === b.id &&
		a.streaming === b.streaming &&
		a.stopReason === b.stopReason &&
		a.error === b.error &&
		a.callsTools === b.callsTools &&
		a.complete === b.complete &&
		a.images === b.images &&
		a.inlineUi === b.inlineUi
	);
}
/**
 * The text a row PAINTS, for the two places that only care what the reader will
 * read: the cold-height estimate and the stateful-markup check below.
 *
 * A `$skill` row's record carries the whole payload, so both of those would
 * otherwise judge a SKILL.md instead of the one line on screen -- the estimate
 * would reserve for kilobytes of prose the row does not draw, and the markup
 * check would call every invocation "unsafe" on the `<` in its own tag. The
 * body is not lost by reading the line here: it goes through the same markdown
 * and safety path when the reader opens the disclosure (agent review round 1,
 * MINOR-3).
 */
const paintedTextOf = (record: { kind?: string; text: string }): string =>
	record.kind === "user" ? editTextOf(record.text) : record.text;
const estimateBuckets = new WeakMap<object, { text: string; bucket: number }>();
function estimateBucket(record: object, text: string): number {
	const cached = estimateBuckets.get(record);
	if (cached?.text === text) return cached.bucket;
	let lines = 1;
	for (let index = 0; index < text.length; index += 1)
		if (text.charCodeAt(index) === 10) lines += 1;
	const bucket = Math.floor(Math.max(text.length / 100, lines) / 8);
	estimateBuckets.set(record, { text, bucket });
	return bucket;
}
const entryRecordRevisions = new WeakMap<object, number>();
let nextEntryRecordRevision = 0;
function entryRecordRevision(record: object): number {
	let revision = entryRecordRevisions.get(record);
	if (revision === undefined) {
		nextEntryRecordRevision += 1;
		revision = nextEntryRecordRevision;
		entryRecordRevisions.set(record, revision);
	}
	return revision;
}

/** Development row-render counter; read by the perf readout below. */
const rowRenderCount = { current: 0 };

/**
 * A fold's first row, redrawn at the trace tier: the fold wrapper carries the
 * gap the row arrived with (D8), so the row inside must not carry it twice.
 *
 * CACHED PER ROW OBJECT, because `TranscriptRow` is memoised on its `row` prop
 * and `buildRows` hands back the SAME row object for an untouched record - a
 * fresh `{...row}` on every render would re-render every fold's first row on
 * every streamed token, which is the per-delta cost `buildRows`' reuse exists
 * to remove. A `WeakMap` lets the copy die with the row it was made from.
 */
const traceTierRows = new WeakMap<Row, Row>();
const atTraceTier = (row: Row): Row => {
	if (row.gap === "trace") return row;
	let copy = traceTierRows.get(row);
	if (!copy) {
		copy = { ...row, gap: "trace" };
		traceTierRows.set(row, copy);
	}
	return copy;
};

/*
 * The GROUP-level twin of `atTraceTier`, for the one caller that passes
 * groups instead of rows: a collapsed run's hidden groups mount inside the
 * bar's disclosure, and the FIRST of them must arrive at the trace tier the
 * way `TraceFold` demotes its first row — otherwise it keeps the turn-tier
 * margin it earned as the turn's opener and the expansion re-introduces a
 * 32px step between the bar and the row beneath it. Same `WeakMap` reuse
 * rule as the row helper: an
 * untouched group keeps its identity so this adds no per-render copies.
 */
const traceTierGroups = new WeakMap<SectionGroup, SectionGroup>();
const atTraceTierGroup = (group: SectionGroup): SectionGroup => {
	const row = atTraceTier(group.row);
	if (row === group.row) return group;
	let copy = traceTierGroups.get(group);
	if (!copy) {
		copy = { ...group, row };
		traceTierGroups.set(group, copy);
	}
	return copy;
};

const itemTierGroups = new WeakMap<SectionGroup, SectionGroup>();
const atItemTierGroup = (group: SectionGroup): SectionGroup => {
	if (group.row.gap !== "trace") return group;
	let copy = itemTierGroups.get(group);
	if (!copy) {
		copy = { ...group, row: { ...group.row, gap: "item" } };
		itemTierGroups.set(group, copy);
	}
	return copy;
};

// Keep one opaque child for disclosure exit retention, but do not construct
// thousands of row elements for an unopened aggregate on every streamed token.
const DeferredTranscriptRows = ({ render }: { render: () => ReactNode }) => (
	<>{render()}</>
);

function ForkPoint() {
	return (
		<div
			data-lo-fork-point=""
			className="mb-4 flex items-center gap-3 text-ink-dim text-meta"
		>
			<span className="h-px flex-1 bg-hairline" />
			<span className="flex min-w-0 items-center gap-1.5 text-center [overflow-wrap:anywhere]">
				<GitFork aria-hidden="true" className="size-3.5 shrink-0" />
				{t("ui.chat.fork_point.label")}
			</span>
			<span className="h-px flex-1 bg-hairline" />
		</div>
	);
}

const TranscriptRow = memo(function TranscriptRow({
	row,
	restoreClamp,
	sessionCwd,
	enter = false,
	openingEcho = false,
	animateStream = false,
	isSmallView,
	scope,
	capable,
	refusedAttachments = NO_REFUSALS,
	conversationId,
	/*
	 * The fold onto `origin/main` that carried #490 (`fix(chat): label every
	 * seeded tool row on open, and keep edit counts a stripped seed drops`) under
	 * this redesign is why this component takes BOTH of these: `foot` is the
	 * redesign's (§E3's per-turn foot line on the row that closes the turn) and
	 * `labelPending` is #490's, which suppresses the output stand-in while the
	 * read that will find a seeded call's arguments is still in flight. They are
	 * independent facts about a row, so the fold is the union rather than a
	 * choice - the same reason the inner `ToolRow` below still reads
	 * `outputFallbackLine`, and why dropping this prop would silently restore the
	 * bug #490 fixed (`bash  … {"text": 200…` drawn as if it were the command).
	 */
	answerRail = false,
	responseStamp,
	foot = null,
	closingLineSuppressed = false,
	labelPending = false,
	undelivered = null,
	labelHoldLate = false,
	labelMarked = false,
	stopping = false,
	settledSound = false,
	supplementCondensed = false,
	opensTurn = false,
	agentMark = null,
	agentName = null,
	onInterruptTurn,
	approvalEpoch = null,
	wakeRhythm = false,
	remote = false,
	placementKnown = false,
	bridgeRemote = false,
	sideConversation,
	todos,
}: {
	row: Row;
	restoreClamp?: boolean;
	todos?: InlineTodos;
	animateStream?: boolean;
	/**
	 * The conversation's owner epoch, as a PRIMITIVE (these rows are memoised over
	 * frontend frames, so the frame itself is not a prop). It is the identity a
	 * saved-profile card's revert press answers on: a gate answer with no epoch
	 * answers nothing, and the card then offers no press.
	 */
	approvalEpoch?: string | null;
	/** Primitive session context keeps memoized rows independent of frontend frames. */
	sessionCwd?: string | null;
	enter?: boolean;
	openingEcho?: boolean;
	isSmallView: boolean;
	scope: AttachmentScope | null;
	capable: boolean;
	/** See `CanonicalTranscriptProps.refusedAttachments`. */
	refusedAttachments?: AttachmentRefusals;
	conversationId?: string;
	sideConversation?: SideConversationSelectionTarget;
	/**
	 * The transcript's one read of the rail setting. A BOOLEAN rather than the
	 * query, for the reason `labelPending` documents below: the rows are
	 * memoised, and the value changes only when the reader flips the switch.
	 */
	answerRail?: boolean;
	responseStamp?: ResponseStamp;
	/** The turn's own foot line, on the row that closes it (§E3). */
	foot?: TurnFoot | null;
	/** The run above carries a bar; see `AssistantRow`'s copy of this prop. */
	closingLineSuppressed?: boolean;
	/**
	 * §F3's per-message failure state, or null. ONE OBJECT FOR THE WHOLE LIST,
	 * and every row but the one it names keeps the null it already had: the rows
	 * are memoised, so a fresh object per row would re-render the transcript on
	 * every paint (the same rule `labelPending` documents one line down).
	 */
	undelivered?: UndeliveredTurn | null;
	/**
	 * A BOOLEAN per row rather than the set: the rows are memoised, and handing
	 * every row the set would re-render all of them each time one id settles.
	 */
	labelPending?: boolean;
	/** The held column has outlived `LABEL_HOLD_MARK_MS`. */
	labelHoldLate?: boolean;
	/** A refusal ended this row's hold: the mark stands in the hold's place. */
	labelMarked?: boolean;
	/**
	 * The pane's stop is in flight (the transcript's own `stopping`): the
	 * image-gen card draws its cancelling step from this. A per-row BOOLEAN for
	 * the same reason `labelHoldLate` is one - the rows are memoised, and a fact
	 * that changes once per press is cheaper compared than threaded as state.
	 */
	stopping?: boolean;
	/**
	 * A terminal settlement row for this sound call exists later in the
	 * transcript, so its cancelled line retires the "Checking for settlement"
	 * clause (design D7, UX U9). A per-row BOOLEAN for `stopping`'s reason: the
	 * rows are memoised and this fact is set membership, not state.
	 */
	settledSound?: boolean;
	/**
	 * Whether the supplement block's own turn currently renders condensed (one
	 * closed bar over its run; `runIsCondensed`). Delivered to the ROW only - the
	 * memo stays bound for every other row kind - and read by `SupplementRow`
	 * for the one-line form (memo §2.8/§2.11, design D1).
	 */
	supplementCondensed?: boolean;
	/**
	 * This row is the one that opens an agent turn (`agentTurnHeads`), so the
	 * agent's picture is drawn above it - once per turn, above the first line,
	 * never beside it. Deliberately not a property of the row type: the head is
	 * a fact of the turn the row sits in, and `agentTurnHeads` is its one
	 * spelling (see `message-avatar.tsx` for why the mark is back at all).
	 */
	opensTurn?: boolean;
	/** The picture to draw when `opensTurn`; null draws nothing (D11). */
	agentMark?: AvatarMark | null;
	/** The speaker's name, for the picture's accessible name (R-3). */
	agentName?: string | null;
	/**
	 * The pane's interrupt press (`CanonicalTranscriptProps.onInterruptTurn`),
	 * for the card's Cancel. Undefined means no control, by rule.
	 */
	onInterruptTurn?: () => void;
	/**
	 * True for a non-first `wake` row inside an expanded `<TurnSummary>` body:
	 * steps top spacing from `mt-0.5` (2px) to `mt-2` (8px) for clean visual
	 * grouping between sequential wakes with zero extra horizontal rules.
	 */
	wakeRhythm?: boolean;
	remote?: boolean;
	placementKnown?: boolean;
	bridgeRemote?: boolean;
}) {
	rowRenderCount.current += 1;
	/*
	 * The row's own subscription: the group labels below are translated, and a
	 * memoised row whose props have not moved would otherwise keep them in the
	 * language of its first paint.
	 */
	useI18nLocale();
	const { record } = row;
	const messageRow = transcriptRowActions(record);
	/*
	 * The line's two clipboard payloads: the visible words and the source form.
	 * Both are handed to the menu instead of being read back out of the DOM,
	 * which is what keeps a fence and a list intact and keeps the selection from
	 * deciding what "copy this row" means.
	 *
	 * DERIVED WHEN THE MENU OPENS, NOT WHEN THE ROW MOUNTS. `copyTextForRecord`
	 * runs the markdown parser over the record's whole body, and doing it in a
	 * `useMemo` here put one parse per mounted row inside the transcript's
	 * single mount task (174 ms inclusive on a long cold open; renderer profile
	 * §4 L2-a) for a menu that is almost never opened. The getter reads
	 * `latestRecord` at the press, so a record REPLACED under a mounted row (a
	 * stream delta, a settle) copies its current text rather than the one the
	 * row mounted with, and the cache is keyed by record identity so a second
	 * open of an unchanged record does not parse again. The payload is the same
	 * function of the same record it always was - only when it is computed moved.
	 */
	const latestRecord = useRef(record);
	latestRecord.current = record;
	const copyPayloadCache = useRef<{
		record: TranscriptRecord;
		payload: TranscriptCopyPayload;
	} | null>(null);
	const getCopyPayload = useCallback((): TranscriptCopyPayload => {
		const current = latestRecord.current;
		const cached = copyPayloadCache.current;
		if (cached && cached.record === current) return cached.payload;
		const payload = {
			text: copyTextForRecord(current),
			markdown: copyMarkdownForRecord(current),
		};
		copyPayloadCache.current = { record: current, payload };
		return payload;
	}, []);
	/**
	 * Message rows are the only focusable lines, and the keyboard opener is
	 * stated rather than left to the browser: Chromium turns Shift+F10 into a
	 * `contextmenu` event on the focused node, and JSDOM does not - dispatching
	 * it here makes the documented key work in both, and costs nothing when the
	 * platform also fires its own (the second open is the same open).
	 */
	const handleRowKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (!messageRow) return;
		if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))
			return;
		event.preventDefault();
		const element = event.currentTarget;
		const view = element.ownerDocument.defaultView;
		if (view === null) return;
		const box = element.getBoundingClientRect();
		element.dispatchEvent(
			new view.MouseEvent("contextmenu", {
				bubbles: true,
				cancelable: true,
				clientX: box.left + box.width / 2,
				clientY: box.top + box.height / 2,
			}),
		);
	};
	const entered = useRef(enter);
	// Keep the same opacity floor through promotion, even if the receipt
	// replaces the pending row while its entrance is still running.
	const enteredAsOpener = useRef(enter && openingEcho);
	let body: JSX.Element | null;
	switch (record.kind) {
		case "user":
			body = (
				<UserRow
					record={record}
					restoreClamp={restoreClamp}
					isSmallView={isSmallView}
					scope={scope}
					capable={capable}
					refusedAttachments={refusedAttachments}
					conversationId={conversationId}
					undelivered={undelivered?.recordId === record.id ? undelivered : null}
					remote={remote}
					placementKnown={placementKnown}
					sideConversation={sideConversation}
				/>
			);
			break;
		case "assistant":
			body = (
				<AssistantRow
					record={record}
					scope={scope}
					// History can paint before placement. Neither unknown nor remote
					// grants a local read, but only remote is a settled refusal.
					localImages={placementKnown ? !remote : null}
					isSmallView={isSmallView}
					revealOnMount={enter}
					animateStream={animateStream}
					closesTurn={row.closesTurn}
					prominentProse={row.prominentProse}
					answerRail={answerRail}
					responseStamp={responseStamp}
					foot={foot}
					closingLineSuppressed={closingLineSuppressed}
					conversationId={conversationId}
					sideConversation={sideConversation}
				/>
			);
			break;
		case "tool":
			/*
			 * THE QUIET CALL IS HIDDEN AT PAINT (design §5; §10.10). Core's S0a half
			 * keeps the name OUT of its `HIDDEN_TOOL_NAMES` (rows.py), which is why the
			 * row reaches this list at all; the reader never sees it, so here the
			 * wrapper and the ledger row both go. An old build showing a small
			 * `no_reply` tool row is the accepted degradation.
			 */
			if (isQuietTurnCall(record)) {
				body = null;
				break;
			}
			body = (
				/*
				 * The redesign's `ToolRow` takes `record`, the two layout flags and
				 * `labelPending`; main's `showAvatar`/`nameColumn` are NOT threaded
				 * because the redesign replaced that row's anatomy (its verb/object
				 * columns and the bubble's own app mark) and main's `nameColumn`
				 * definition was already gone from this file's merge. `labelPending`
				 * is the one prop #490 added that the new anatomy still needs.
				 */
				<ToolRow
					record={record}
					isSmallView={isSmallView}
					scope={scope}
					approvalEpoch={approvalEpoch}
					labelPending={labelPending}
					labelHoldLate={labelHoldLate}
					labelMarked={labelMarked}
					stopping={stopping}
					settledSound={settledSound}
					onInterruptTurn={onInterruptTurn}
				/>
			);
			break;
		case "custom":
			body =
				record.customType === "team_bridge_message" ? (
					<BridgeIncomingRow
						record={record}
						isSmallView={isSmallView}
						scope={scope}
						remote={bridgeRemote}
					/>
				) : record.receipt ? (
					<HubRow record={record} isSmallView={isSmallView} scope={scope} />
				) : (
					<NoticeRow record={record} isSmallView={isSmallView} scope={scope} />
				);
			break;
		case "peer":
			body = <PeerRow record={record} isSmallView={isSmallView} />;
			break;
		case "ask_response":
		case "ask_timeout":
			body = <AskCard record={record} isSmallView={isSmallView} />;
			break;
		case "wake":
			body = <WakeRow record={record} isSmallView={isSmallView} />;
			break;
		/*
		 * The supplement block ("Highlights"): files and sandboxed frames under the
		 * answer it belongs to. A STATEMENT row (`isStatementRow`), so the fold keeps
		 * it outside the condensed span and the answer above keeps its caption.
		 */
		case "supplement":
			body = (
				<SupplementRow
					record={record}
					sessionId={scope?.sessionId ?? null}
					cwd={sessionCwd}
					condensed={supplementCondensed}
				/>
			);
			break;
		case "collapsed_segment":
			body = null;
			break;
		default:
			body = (
				<NoticeRow record={record} isSmallView={isSmallView} scope={scope} />
			);
	}
	/*
	 * THE CLIPPED ROW (core `docs/DESKTOP_API.md`, "Clipped rows"). A cut message
	 * keeps its preview and gains the marker line beneath it; a WITHHELD row
	 * (`omitted`) has an empty payload, so the placeholder stands in for its
	 * body - applied BEFORE the null check, since a withheld row may have no
	 * body at all (`clippedRowBody`). Only the parent conversation's rows can
	 * be fetched by ref: a contained child's transcript reads as "cannot expand".
	 */
	body = clippedRowBody(
		body,
		record.clipped,
		scope && !scope.childId ? scope.sessionId : null,
	);
	if (body === null) return null;
	return (
		<TranscriptCopyMenu
			getPayload={getCopyPayload}
			answerTimestamp={
				isFinalResponse(record) ? responseStampTime(record.ts) : undefined
			}
		>
			<div
				data-record-id={record.id}
				// The row's SPEAKER, as a machine-readable marker beside the id. It exists because
				// nothing in the DOM said which kind a row was: the id names the record, not the
				// party, so a rig counting user rows had to guess from layout classes - and the
				// guess one made (two attributes the app has never rendered) read 0 over a
				// transcript that plainly painted the row (agent review R-5, design D1). The
				// VALUE is the record's own `kind` (`canonical-transcript-types.ts`), emitted
				// verbatim rather than mapped, so a new record kind is identifiable the day it
				// exists instead of the day someone remembers to extend a list.
				data-record-kind={record.kind}
				data-lo-opening-echo={enteredAsOpener.current ? "" : undefined}
				/*
				 * MESSAGE-LEVEL ROWS ARE TAB STOPS; every other line is not. The
				 * affordance and the focusability are the same fact (a message row is
				 * a thing the reader can act on), so both read `transcriptRowActions`
				 * and neither can drift into a focusable tool row or a message the
				 * keyboard cannot reach. `data-lo-message-row` is the address the
				 * transcript's Mod+Shift+C handler reads to find the focused row's
				 * record without guessing from layout classes.
				 */
				data-lo-message-row={messageRow ? "" : undefined}
				role={messageRow ? "group" : undefined}
				aria-label={
					messageRow
						? record.kind === "user"
							? t("ui.chat.transcript_copy.row.your_message")
							: t("ui.chat.transcript_copy.row.agent_message")
						: undefined
				}
				tabIndex={messageRow ? 0 : undefined}
				onKeyDown={messageRow ? handleRowKeyDown : undefined}
				data-completion-anchor={record.id}
				// Only `"true"` is ever queried, so the attribute is omitted rather
				// than emitted as `"false"` on every row of a long transcript.
				data-completion-complete={
					"complete" in record &&
					record.complete === true &&
					(record.kind !== "assistant" ||
						(!record.streaming && Boolean(record.text)))
						? "true"
						: undefined
				}
				className={cn(
					GAP[row.gap][isSmallView ? 1 : 0],
					wakeRhythm && WAKE_GROUP_ROW_SPACING,
					/*
					 * THE FOCUSABLE WRAPPER IS THE GROUP, because focus lands HERE and
					 * not on the inner message box. Without this class the gutter
					 * overlay's `group-focus-within` had no ancestor that ever matched:
					 * the row took focus, the inner `MessageContainer`/turn `group` did
					 * not, and the control stayed at opacity 0 in the real frame (the
					 * manager's `focused-gutter` capture). `group` on the focusable
					 * element is what makes "focus the message" reveal the message's
					 * control.
					 *
					 * The wrapper's own ring is REMOVED and drawn by the message block
					 * instead (`group-focus-visible:outline-*` on the user bubble and
					 * the answer's content box): a 2px ring around the full-width row
					 * read as a green rectangle across empty gutter, not as focus on
					 * this message. The indicator still exists - it moved to the box
					 * that is the message - which is the condition the stylesheet sets
					 * for an `outline-none` in a component (styles/index.css).
					 */
					messageRow && "group focus-visible:outline-none",
					/*
					 * A live-arriving user row - this window's echo or a message from
					 * the TUI, a peer or another window - rises into place; every other
					 * arriving row is ink only (`lo-transcript-arrival-rise` in
					 * styles/index.css, F4).
					 * `entered` is fixed at mount, so the class never changes on this
					 * node and the animation plays exactly once.
					 */
					entered.current &&
						record.kind !== "assistant" &&
						(record.kind === "user"
							? "lo-transcript-arrival-rise"
							: "lo-transcript-arrival"),
				)}
			>
				{/*
				 * THE AGENT'S PICTURE, ONCE PER TURN AND ABOVE THE FIRST LINE (see
				 * `message-avatar.tsx` for the operator request and the D11 constraints
				 * it keeps). It is a SIBLING of `body` inside this gapped wrapper, not a
				 * prefix inside it: a mark in the line's flow would narrow the measure of
				 * every line in the row, which is the gutter D11 measured and deleted.
				 * Same wrapper, so the 32px turn gap still sits above the mark.
				 */}
				{row.forkPoint && <ForkPoint />}
				{opensTurn && agentMark ? (
					<MessageAvatar mark={agentMark} name={agentName} />
				) : null}
				{body}
				{/* Expanded transcript mode has a raw tool row instead of a summary. */}
				{todos && <TodoProgress view={todos} />}
				{todos?.open && <InlineTodoList view={todos} />}
			</div>
		</TranscriptCopyMenu>
	);
});

/**
 * How long a click's `lop:open:requested` mark stays usable as a trace origin.
 *
 * Between the click and the first painted row sit a window recreation, an IPC
 * round trip and a history read; a minute is far longer than the worst honest
 * sample and far shorter than "the user came back to this window later", which
 * is the case that would otherwise be measured as a multi-second click.
 */
const OPEN_TRACE_MS = 60_000;

/**
 * The one sentence a refused checkpoint jump says.
 *
 * Both failure moments speak it — the near path's budget refusing to walk
 * further, and a row that vanished between reachability and reveal — because
 * the reader's situation is the same either way: the tick points at something
 * this view cannot show. An INFO toast rather than an error: the reader asked
 * for a place in their own history, and the answer is "further back than this
 * view has loaded", not a failed request to retry.
 *
 * The noun is the UI's own: the cards and tick labels say "Turn N", and
 * "checkpoint" is this design's internal word - it appears nowhere a reader
 * can see it (design round 1, D4). The sentence ends with the STEP (UX round
 * 1, U2): the transcript's own gesture - scroll up for older pages - is what
 * changes the answer, and a refusal without it is a dead end. The search
 * jump's copy carries the same tail.
 */
function checkpointJumpMissCopy(): string {
	// A function, not a constant: read per refusal so it speaks the locale
	// active now, not the one active when this module loaded.
	return t("ui.chat.canonical.checkpoint_jump.miss");
}

/**
 * The reader's place in the transcript scroller, as the paint cache stores it.
 *
 * Mirrors `use-scroll-paging.ts`'s `sampleAnchor` rule - the first row whose
 * bottom is still below the scrollport's top is the row the reader is looking
 * at, including one scrolled halfway off - and states it in the cache's terms
 * (`PaintedScroll`) rather than the paging hook's. Within 1px of the bottom
 * edge (`scrollHeight - clientHeight - scrollTop <= 1`) is the live tail.
 */
function measuredScroll(
	region: HTMLElement,
	recovering = false,
): PaintedScroll {
	const range = Math.max(0, region.scrollHeight - region.clientHeight);
	if (range - region.scrollTop <= 1) return PINNED_SCROLL;
	const top = region.getBoundingClientRect().top;
	for (const row of region.querySelectorAll<HTMLElement>("[data-record-id]")) {
		// An open summary wraps all its children. During recovery only the
		// trigger represents the bar; sample a visible child in its own right.
		const point =
			recovering && row.hasAttribute("data-turn-summary")
				? (row.querySelector("button[aria-expanded]") ?? row)
				: row;
		const rect = point.getBoundingClientRect();
		if (rect.bottom <= top) continue;
		const id = row.dataset.recordId;
		if (!id) continue;
		const place = {
			pinned: false,
			id,
			offsetPx: Math.round(rect.top - top),
		} as const;
		return !recovering &&
			rect.top < top &&
			row.dataset.recordKind === "user" &&
			row.querySelector('[data-lo-user-turn-toggle][aria-expanded="false"]')
			? { ...place, userTurnClamped: true }
			: place;
	}
	return PINNED_SCROLL;
}

/**
 * A fold group as the aggregation pass hands it on: the partition's own
 * variants unchanged. A run group used to carry a section flag
 * (`isNewestTurn`) for the fold's condense; the condense is retired (the
 * fold's open state is the reader's, see `fold-open.ts`), so the decoration
 * is gone with it.
 */
/**
 * Single-tier transcript entries render flat rows inside and outside
 * `<TurnSummary>` bars (the competing `<TraceFold>` tier is retired).
 */
type SectionGroup = { kind: "row"; row: Row };

/**
 * The transcript pane, inside the one credential probe its Speak controls share.
 *
 * ONE PROBE FOR THE WHOLE PANE (`SpeechGateScope`, `speak-control.tsx`): every
 * answer row, quote strip and link toolbar below reads the speech gate from the
 * scope instead of mounting its own credential query observer set per row,
 * which on a 61-row open was 18-34% of the mount task when those queries were
 * stale (renderer profile §4 L2-b). The scope hands down the probe's own
 * memoised answer, so every control renders the same gate and reason it did,
 * and a credential change still reaches all of them through the one
 * subscription. A wrapper rather than a provider inside the pane's JSX so the
 * pane's own render tree, and its diff, are untouched.
 */
type ChatEntry =
	| {
			kind: "ask";
			card: InlineAskCard;
			fallback?: boolean;
			requestId?: string;
	  }
	| {
			kind: "group";
			todos?: InlineTodos;
			group: SectionGroup;
			suppressClosingLine: boolean;
			/**
			 * Whether this group renders below a bar of its run. The row beneath
			 * the bar's rule re-tiers at the render pass (`atItemTierGroup`); this
			 * flag is the walk's half of that decision, set where the bar is
			 * placed.
			 */
			afterBar?: boolean;
			/**
			 * The run whose collapse plan the supplement block's condensed state
			 * reads, carried ONLY by a supplement group.
			 *
			 * An object rather than a boolean, deliberately: `segment.collapsed`
			 * is reader-independent (an OPEN bar still renders), so the answer must
			 * be read at RENDER time against the live `openRuns` - baking a boolean
			 * into this memo would freeze the reader's expansion one commit behind.
			 * And it is set only where it is consumed: every other group carries
			 * nothing, so a bar opening re-renders one block, not the run.
			 */
			supplementRun?: RunCollapsePlan;
	  }
	| {
			kind: "bar";
			todos?: InlineTodos;
			segment: SegmentPlan;
			/** The whole run's ids: the bar's long-standing `data-run-ids`. */
			runIds: readonly string[];
			children: SectionGroup[];
			/**
			 * The segment's pictures, computed HERE because the bar's children
			 * are unmounted while it is collapsed and these are what they would
			 * have shown. The segment's own rows rather than the whole run: a bar
			 * shows exactly what it hides, and a pinned row that stays on screen
			 * keeps drawing its own media.
			 */
			images: TranscriptImage[];
	  };

type BarEntry = Extract<ChatEntry, { kind: "bar" }>;
type GroupEntry = Extract<ChatEntry, { kind: "group" }>;
type AskEntry = Extract<ChatEntry, { kind: "ask" }>;

type RenderGroupFn = (
	group: SectionGroup,
	suppressClosingLine: boolean,
	supplementCondensed?: boolean,
	opensTurn?: boolean,
	wakeRhythm?: boolean,
	todos?: InlineTodos,
) => JSX.Element | null;

const GAP_PX = {
	first: 0,
	trace: 2,
	consecutiveBar: 8,
	item: 12,
	turn: 32,
} as const;
/**
 * 8px vertical breathing rhythm (`mt-2`) between sequential wake rows inside an
 * expanded `<TurnSummary>` body; resolved through `cn()` so `tailwind-merge`
 * replaces `GAP[row.gap]` cleanly without stacking margins.
 */
const WAKE_GROUP_ROW_SPACING = "mt-2";

/**
 * Memoized collapsed-bar body. Computes `condenseSentence` lazily inside
 * `getPayload` (only when the context menu opens) instead of twice per bar on
 * every render, and keeps `condensedMedia` identity stable across renders so
 * `TurnSummary` stays memoized for media-bearing collapsed bars.
 */
const CollapsedBarEntry = memo(function CollapsedBarEntry({
	entry,
	summaryArrival,
	isSmallView,
	isActivityBar,
	activityWorking,
	activeTurnStartedAtMs,
	sessionId,
	isOpen,
	marksHead,
	agentMark,
	agentName,
	mediaScope,
	onOpenChange,
	hasSpans,
	spanLoading,
	spanRetrying,
	spanLoadingMore,
	spanError,
	continuationAfterId,
	remainingRows,
	onRetry,
	onLoadMore,
	openRenderToken,
	renderGroupRef,
}: {
	entry: BarEntry;
	summaryArrival?: boolean;
	isSmallView: boolean;
	isActivityBar: boolean;
	activityWorking: WorkingLineProps | null;
	activeTurnStartedAtMs?: number | null;
	sessionId?: string | null;
	isOpen: boolean;
	marksHead: boolean;
	agentMark: AvatarMark | null;
	agentName: string | null;
	mediaScope: AttachmentScope | null;
	onOpenChange: (next: boolean) => void;
	hasSpans: boolean;
	spanLoading: boolean;
	spanRetrying: boolean;
	spanLoadingMore: boolean;
	spanError: boolean;
	continuationAfterId?: string;
	remainingRows?: number | null;
	onRetry?: () => void;
	onLoadMore?: () => void;
	/** Null while closed so unrelated pane updates never re-render closed bars. */
	openRenderToken: number | null;
	renderGroupRef: { readonly current: RenderGroupFn };
}) {
	void openRenderToken;
	const latestSegment = useRef(entry.segment);
	latestSegment.current = entry.segment;
	const copyCache = useRef<{
		segment: SegmentPlan;
		payload: TranscriptCopyPayload;
	} | null>(null);
	const getCopyPayload = useCallback((): TranscriptCopyPayload => {
		const segment = latestSegment.current;
		const cached = copyCache.current;
		if (cached && cached.segment === segment) return cached.payload;
		const sentence = condenseSentence(segment);
		const payload = { text: sentence, markdown: sentence };
		copyCache.current = { segment, payload };
		return payload;
	}, []);
	const renderCondensedMedia = useCallback(
		(expand: () => void) => (
			<FoldMedia
				images={entry.images}
				scope={mediaScope}
				onRevealMore={expand}
				indent="flush"
			/>
		),
		[entry.images, mediaScope],
	);
	const spanExpansion = useMemo(
		() =>
			hasSpans && onRetry
				? {
						loading: spanLoading,
						retrying: spanRetrying,
						loadingMore: spanLoadingMore,
						error: spanError,
						onRetry,
						continuationAfterId,
						remainingRows,
						onLoadMore,
					}
				: null,
		[
			hasSpans,
			spanLoading,
			spanRetrying,
			spanLoadingMore,
			spanError,
			onRetry,
			continuationAfterId,
			remainingRows,
			onLoadMore,
		],
	);
	const { segment } = entry;
	return (
		<TranscriptCopyMenu getPayload={getCopyPayload}>
			<div className={GAP[segment.gap][isSmallView ? 1 : 0]}>
				{marksHead && agentMark ? (
					<MessageAvatar mark={agentMark} name={agentName} />
				) : null}
				<TurnSummary
					className={summaryArrival ? "lo-transcript-arrival" : undefined}
					todos={entry.todos}
					recordIds={entry.runIds}
					segmentIds={segment.segmentIds}
					anchorRecordId={segment.firstId}
					durationS={segment.facts.durationS}
					actionCount={segment.facts.actions}
					partial={segment.facts.partial}
					title={segment.facts.title}
					active={isActivityBar}
					turnActive={segment.turnActive}
					activeStartedAtMs={
						isActivityBar &&
						activityWorking?.clock !== false &&
						!segment.facts.partial
							? ((segment.facts.actions > 0
									? segment.facts.activeStartedAtMs
									: null) ??
								activityWorking?.startedAt ??
								activeTurnStartedAtMs ??
								null)
							: null
					}
					activeElapsedBaseS={
						isActivityBar ? segment.facts.activeElapsedBaseS : undefined
					}
					activePhaseLabel={
						isActivityBar && activityWorking
							? workingActivityHeading(activityWorking.activity)
							: undefined
					}
					intents={segment.facts.intents}
					latestIntent={segment.facts.latestIntent}
					activeTool={segment.facts.activeTool}
					recentBrowsing={segment.facts.recentBrowsing}
					recentWebTarget={segment.facts.recentWebTarget}
					webActivityAtMs={segment.facts.webActivityAtMs}
					sessionId={sessionId}
					inFlightComposingCount={segment.facts.inFlightComposingCount}
					proseSummary={segment.facts.proseSummary}
					receiptSender={segment.facts.receiptSender}
					group={
						segment.facts.group === null
							? null
							: {
									count: segment.facts.group.count,
									spanS: quietGroupSpanS(segment.facts.group),
									family: segment.facts.group.family,
									firstTs: segment.facts.group.firstTs,
									lastTs: segment.facts.group.lastTs,
								}
					}
					label={segment.label}
					labelKind={segment.labelKind?.kind ?? null}
					firstTs={segment.facts.firstTs ?? null}
					lastTs={segment.facts.lastTs ?? null}
					completed={segment.completed}
					episode={
						segment.internal == null
							? null
							: {
									receipts: segment.internal.receipts,
									active: segment.active && segment.internal.live,
									phaseLine: null,
								}
					}
					open={isOpen}
					onOpenChange={onOpenChange}
					spanExpansion={spanExpansion}
					condensedMedia={
						entry.images.length > 0 ? renderCondensedMedia : undefined
					}
					mediaCount={segment.condensedMediaCount ?? entry.images.length}
				>
					<DeferredTranscriptRows
						render={() =>
							entry.children.map((child, index) =>
								renderGroupRef.current(
									index === 0 ? atTraceTierGroup(child) : child,
									true,
									false,
									false,
									index > 0 && child.row.record.kind === "wake",
								),
							)
						}
					/>
				</TurnSummary>
			</div>
		</TranscriptCopyMenu>
	);
});

type UnifiedTranscriptSlotBaseProps = {
	entryKey: string;
	signature: string;
	sessionKey: string;
	expanded: boolean;
	anchorHeader: boolean;
	recordIds: readonly string[];
	representation: string;
	gap: number;
	media: boolean;
	live: boolean;
	active: boolean;
	arrival: boolean;
	fromHeight: number | null;
	fromFirstHeight: number | null;
	layout: ScrollLayoutCoordinator;
	extents: Map<string, SlotExtent>;
	onSlotElement: (key: string, element: HTMLElement | null) => void;
};

type UnifiedTranscriptSlotProps =
	| (UnifiedTranscriptSlotBaseProps & {
			slotKind: "group";
			entry: GroupEntry;
			restoreClamp: boolean;
			enter: boolean;
			openingEcho: boolean;
			animateStream: boolean;
			isSmallView: boolean;
			mediaScope: AttachmentScope | null;
			attachmentsCapable: boolean;
			refusedAttachments: AttachmentRefusals;
			conversationId?: string;
			sessionCwd?: string | null;
			approvalEpoch: string | null;
			labelPending: boolean;
			labelHoldLate: boolean;
			labelMarked: boolean;
			foot: TurnFoot | null;
			undelivered: UndeliveredTurn | null;
			answerRail: boolean;
			responseStamp: ResponseStamp | undefined;
			stopping: boolean;
			settledSound: boolean;
			supplementCondensed: boolean;
			marksHead: boolean;
			agentMark: AvatarMark | null;
			agentName: string | null;
			onInterruptTurn?: () => void;
			remote: boolean;
			placementKnown: boolean;
			bridgeRemote: boolean;
			sideConversation?: SideConversationSelectionTarget;
	  })
	| (UnifiedTranscriptSlotBaseProps & {
			slotKind: "bar";
			entry: BarEntry;
			isSmallView: boolean;
			isActivityBar: boolean;
			activityWorking: WorkingLineProps | null;
			activeTurnStartedAtMs?: number | null;
			sessionId?: string | null;
			marksHead: boolean;
			agentMark: AvatarMark | null;
			agentName: string | null;
			mediaScope: AttachmentScope | null;
			onOpenChange: (next: boolean) => void;
			hasSpans: boolean;
			spanLoading: boolean;
			spanRetrying: boolean;
			spanLoadingMore: boolean;
			spanError: boolean;
			continuationAfterId?: string;
			remainingRows?: number | null;
			onRetry?: () => void;
			onLoadMore?: () => void;
			openRenderToken: number | null;
			renderGroupRef: { readonly current: RenderGroupFn };
	  })
	| (UnifiedTranscriptSlotBaseProps & {
			slotKind: "ask";
			entry: AskEntry;
			isSmallView: boolean;
			marksHead: boolean;
			agentMark: AvatarMark | null;
			agentName: string | null;
			onAnswer?: NonNullable<
				CanonicalTranscriptProps["inlineAskFeed"]
			>["onAnswer"];
	  })
	| (UnifiedTranscriptSlotBaseProps & {
			slotKind: "multi";
			children: ReactNode;
	  });

/**
 * Single stable memoized component type mounted at every `key={slot.key}` whose
 * root is ALWAYS `<TranscriptEntrySlot>`. Keeping one component type across
 * `group`, `bar`, `ask`, and `multi` ensures live representation swaps
 * (`group -> bar`, `multi -> bar`, `bar -> inline`) and `1 -> 2` candidate
 * growth never unmount/remount `TranscriptEntrySlot` (preserving `previous`
 * representation ref, height-swap interpolation, `layout.commit()`, and
 * `[data-lo-entry-key]` DOM node identity), while flat primitive/stable props
 * let `React.memo` bail out before recreating `children` on unchanged rows
 * during streaming prose deltas.
 */
const UnifiedTranscriptSlot = memo(function UnifiedTranscriptSlot(
	props: UnifiedTranscriptSlotProps,
) {
	// A fresh bar can inherit a list that is already on screen. Fade just
	// the new summary, never its payload ancestor (and thus the entire plan).
	// Like TranscriptEntrySlot, latch arrival at mount, not on each tool.
	const summaryArrival = useRef(
		props.arrival &&
			props.slotKind === "bar" &&
			props.entry.todos?.live === true,
	);
	let body: ReactNode;
	if (props.slotKind === "group") {
		const group = props.entry.afterBar
			? atItemTierGroup(props.entry.group)
			: props.entry.group;
		// Wrap the single row in a 1-element array matching `"multi"`'s `flatMap`
		// child shape so `1 -> 2` candidate growth also reconciles the first
		// `<TranscriptRow>` fiber and focus in place. Only allocates on actual
		// renders (never when `React.memo` bails out on unchanged rows).
		body =
			group.row.record.kind === "collapsed_segment"
				? [null]
				: [
						<TranscriptRow
							todos={props.entry.todos}
							sessionCwd={props.sessionCwd}
							approvalEpoch={props.approvalEpoch}
							key={mountKeyOf(group.row.record)}
							row={group.row}
							restoreClamp={props.restoreClamp}
							enter={props.enter}
							openingEcho={props.openingEcho}
							animateStream={props.animateStream}
							isSmallView={props.isSmallView}
							scope={props.mediaScope}
							capable={props.attachmentsCapable}
							refusedAttachments={props.refusedAttachments}
							conversationId={props.conversationId}
							labelPending={props.labelPending}
							labelHoldLate={props.labelHoldLate}
							labelMarked={props.labelMarked}
							foot={props.foot}
							closingLineSuppressed={props.entry.suppressClosingLine}
							undelivered={props.undelivered}
							answerRail={props.answerRail}
							responseStamp={props.responseStamp}
							stopping={props.stopping}
							settledSound={props.settledSound}
							supplementCondensed={props.supplementCondensed}
							opensTurn={props.marksHead}
							agentMark={props.agentMark}
							agentName={props.agentName}
							onInterruptTurn={props.onInterruptTurn}
							remote={props.remote}
							placementKnown={props.placementKnown}
							bridgeRemote={props.bridgeRemote}
							sideConversation={props.sideConversation}
						/>,
					];
	} else if (props.slotKind === "bar") {
		body = (
			<CollapsedBarEntry
				entry={props.entry}
				summaryArrival={summaryArrival.current}
				isSmallView={props.isSmallView}
				isActivityBar={props.isActivityBar}
				activityWorking={props.activityWorking}
				activeTurnStartedAtMs={props.activeTurnStartedAtMs}
				sessionId={props.sessionId}
				isOpen={props.expanded}
				marksHead={props.marksHead}
				agentMark={props.agentMark}
				agentName={props.agentName}
				mediaScope={props.mediaScope}
				onOpenChange={props.onOpenChange}
				hasSpans={props.hasSpans}
				spanLoading={props.spanLoading}
				spanRetrying={props.spanRetrying}
				spanLoadingMore={props.spanLoadingMore}
				spanError={props.spanError}
				continuationAfterId={props.continuationAfterId}
				remainingRows={props.remainingRows}
				onRetry={props.onRetry}
				onLoadMore={props.onLoadMore}
				openRenderToken={props.openRenderToken}
				renderGroupRef={props.renderGroupRef}
			/>
		);
	} else if (props.slotKind === "ask") {
		const { card } = props.entry;
		body = (
			<div
				key={card.key}
				className={GAP.item[props.isSmallView ? 1 : 0]}
				data-inline-ask-tail={props.entry.fallback ? "" : undefined}
			>
				{props.marksHead && props.agentMark ? (
					<MessageAvatar mark={props.agentMark} name={props.agentName} />
				) : null}
				<AskCard
					isSmallView={props.isSmallView}
					ownRow
					requestId={props.entry.requestId}
					{...("record" in card
						? { record: card.record }
						: { ask: card.ask, onAnswer: props.onAnswer })}
				/>
			</div>
		);
	} else {
		body = props.children;
	}

	return (
		<TranscriptEntrySlot
			entryKey={props.entryKey}
			signature={props.signature}
			sessionKey={props.sessionKey}
			expanded={props.expanded}
			anchorHeader={props.anchorHeader}
			recordIds={props.recordIds}
			representation={props.representation}
			gap={props.gap}
			media={props.media}
			live={props.live}
			active={props.active}
			arrival={props.arrival && !summaryArrival.current}
			fromHeight={props.fromHeight}
			fromFirstHeight={props.fromFirstHeight}
			layout={props.layout}
			extents={props.extents}
			onSlotElement={props.onSlotElement}
		>
			{body}
		</TranscriptEntrySlot>
	);
});

/*
 * THE LIGHTWEIGHT FRAME PAINTED IN THE CLICK'S OWN COMMIT (architect job
 * 2c7355d0a83d).
 *
 * WHY. Mounting the real transcript inside the click task cost 87-141 ms of
 * main-thread busy time after a conversation click (open-trace live receipts on
 * 0.85.6): tearing down the departing transcript, mounting up to 200 cached
 * rows in one commit, and the browser's style/layout/paint of that frame. The
 * snapshot IPC arriving 33-79 ms after the click waited ~104 ms behind it. This
 * placeholder keeps the pane's exact outer geometry - the same column, the same
 * scroller with the same inset - with no rows, so the first frame paints the
 * conversation's frame at once and the real transcript mounts after the first
 * snapshot folds (or at the deadline) in one commit (see
 * `deferred-transcript-mount.ts`).
 *
 * NO ROWS, NO HOOKS, NO TRANSCRIPT STATE: the pane itself does not mount until
 * the gate opens, so none of its render work, subscriptions or layout effects
 * run in the click task either.
 */
const TranscriptMountPlaceholder = memo(function TranscriptMountPlaceholder({
	containerRef,
}: {
	containerRef: RefObject<HTMLDivElement>;
}) {
	return (
		<div
			data-lo-transcript-placeholder=""
			className={cn(
				CHAT_COLUMN_CONTAINER,
				"transition-none",
				/*
				 * The same column the pane paints: `min-h-16`, `flex-1 basis-0` so the
				 * placeholder and the real transcript occupy the same box and the swap
				 * moves nothing.
				 */
				"relative flex min-h-16 flex-1 basis-0 flex-col",
			)}
		>
			<div className="relative flex min-h-0 grow flex-col">
				<div
					ref={containerRef}
					data-lo-canonical-transcript={true}
					data-lo-transcript-placeholder-scroller=""
					className={cn(
						"relative flex min-h-0 w-full grow flex-col",
						"[scrollbar-gutter:stable_both-edges] will-change-[scroll-position] [overflow-anchor:auto] [transform:translateZ(0)]",
						"overflow-auto px-4 pt-6 pb-4",
					)}
				/>
			</div>
		</div>
	);
});

export const CanonicalTranscript: FC<CanonicalTranscriptProps> = memo(
	function CanonicalTranscript(props: CanonicalTranscriptProps) {
		const target = props.pagingSessionId ?? props.frontend?.session_id ?? null;
		const gate = useDeferredTranscriptMount({
			target,
			snapshotInHand: props.frontend != null,
		});
		/*
		 * THE SAVED READING PLACE TRAVELS ACROSS THE DEFERRAL.
		 *
		 * The session hook spends `paintScroll` on the click commit's first frame
		 * (`use-canonical-session`), and the snapshot arm retires it too; the old
		 * pane was already mounted when either happened and kept the value in its
		 * `restorePending` ref. A deferred pane mounts after that, so the wrapper -
		 * the only component alive during the placeholder commit - takes the place
		 * the click's frame carried and hands it to the pane's own first render.
		 * Later renders pass the live prop, exactly as the always-mounted pane saw
		 * it, so the place is restored once and never re-applied.
		 */
		const retainedScroll = useRef<PaintedScroll | null | undefined>(undefined);
		if (retainedScroll.current === undefined) {
			retainedScroll.current = props.restoredScroll ?? null;
		}
		/*
		 * Whether the pane's first commit carries the snapshot (the immediate
		 * seeded-switch mount). Read once here, where the gate's own decision is
		 * known, so a deferred pane mounting at the snapshot fold is NOT budgeted:
		 * only the snapshot-in-hand mount is the one this wrapper used to commit
		 * with the whole cached window.
		 */
		const initialSnapshotInHand = useRef<boolean | null>(null);
		if (initialSnapshotInHand.current === null)
			initialSnapshotInHand.current = gate.mount && !gate.deferred;
		const paneRendered = useRef(false);
		const restoredScroll =
			gate.deferred && !paneRendered.current
				? (retainedScroll.current ?? null)
				: props.restoredScroll;
		useLayoutEffect(() => {
			if (gate.mount) paneRendered.current = true;
		}, [gate.mount]);
		if (!gate.mount) {
			return <TranscriptMountPlaceholder containerRef={props.containerRef} />;
		}
		return (
			<CanonicalTranscriptMounted
				{...props}
				restoredScroll={restoredScroll}
				initialSnapshotInHand={initialSnapshotInHand.current === true}
			/>
		);
	},
);

const CanonicalTranscriptMounted: FC<CanonicalTranscriptProps> = memo(
	function CanonicalTranscriptMounted(props: CanonicalTranscriptProps) {
		/*
		 * Settled detached jobs by id, for the media generating cards: a fact about
		 * the LIST (the settlement is a later row), so it is derived once here and
		 * read by context rather than threaded through every row's memo props.
		 */
		const records = props.transcript.records;
		const prevSettlementsRef = useRef<{
			records: readonly TranscriptRecord[];
			settlements: ReturnType<typeof mediaJobSettlementsOf>;
		} | null>(null);
		const settlements = useMemo(() => {
			const prev = prevSettlementsRef.current;
			if (prev !== null && prev.records.length === records.length) {
				let settlementChanged = false;
				for (let i = 0; i < records.length; i += 1) {
					const a = prev.records[i];
					const b = records[i];
					if (a === b) continue;
					// A status call can settle in place without changing list length.
					if (
						a.kind === "custom" ||
						b.kind === "custom" ||
						(a.kind === "tool" && a.toolName === "video_status") ||
						(b.kind === "tool" && b.toolName === "video_status")
					) {
						settlementChanged = true;
						break;
					}
				}
				if (!settlementChanged) {
					prevSettlementsRef.current = {
						records,
						settlements: prev.settlements,
					};
					return prev.settlements;
				}
			}
			const next = mediaJobSettlementsOf(records);
			prevSettlementsRef.current = { records, settlements: next };
			return next;
		}, [records]);
		return (
			<ProviderRecoveryContext.Provider
				value={
					props.providerRecovery &&
					props.providerRecovery.sessionId === props.frontend?.session_id &&
					!props.attachmentScope?.childId &&
					!props.gate &&
					props.status === "live"
						? props.providerRecovery
						: null
				}
			>
				<MediaJobSettlementsContext.Provider value={settlements}>
					<SpeechGateScope conversationId={props.conversationId ?? null}>
						<CanonicalTranscriptPane {...props} />
					</SpeechGateScope>
				</MediaJobSettlementsContext.Provider>
			</ProviderRecoveryContext.Provider>
		);
	},
);

/**
 * Isolates `useActiveCheckpoint` state inside its own `memo()` boundary so
 * scroll-driven `activeCheckpointId` updates re-render only `<CheckpointRail>`
 * instead of the entire `CanonicalTranscriptPane`.
 */
const TranscriptCheckpointRail = memo(function TranscriptCheckpointRail({
	regionRef,
	rows,
	checkpoints,
	railEntries,
	virtualCue,
	presentedHead,
	sessionId,
	getResidentRecord,
	building,
	onJump,
}: {
	regionRef: RefObject<HTMLDivElement | null>;
	rows: readonly ActiveCueRow[];
	checkpoints: Parameters<typeof useActiveCheckpoint>[2];
	railEntries: CheckpointRailProps["checkpoints"];
	virtualCue: Parameters<typeof useActiveCheckpoint>[3];
	/** First record id in the presented suffix; ensures suffix widening re-syncs the rail. */
	presentedHead: string | undefined;
	sessionId: string;
	getResidentRecord: CheckpointRailProps["getResidentRecord"];
	building: boolean;
	onJump: CheckpointRailProps["onJump"];
}) {
	void presentedHead;
	const { activeId, loadedIds } = useActiveCheckpoint(
		regionRef,
		rows,
		checkpoints,
		virtualCue,
	);
	return (
		<CheckpointRail
			sessionId={sessionId}
			checkpoints={railEntries}
			getResidentRecord={getResidentRecord}
			building={building}
			loadedIds={loadedIds}
			activeId={activeId}
			onJump={onJump}
		/>
	);
});

const CanonicalTranscriptPane: FC<CanonicalTranscriptProps> = ({
	aidaWake = null,
	onComposeReply,
	providerLoginEnabled = false,
	frontend,
	transcript,
	inlineAskFeed,
	gate,
	waiting,
	starting,
	startingAfterId,
	startingSession,
	cloudWait,
	startingSince,
	stopping,
	onInterruptTurn,
	idleDisputed,
	workingLine,
	loadingOlder,
	onLoadOlder,
	onLoadOlderOutcome,
	pagingSessionId,
	pagingNewSession = false,
	onExpandSpan,
	onLoadAround,
	olderFailed,
	onRetryHydration,
	olderTransportDown,
	openFrame,
	cachedOlderRowsExist = false,
	containerRef,
	onJumpToLatest,
	isSmallView,
	agentMark = null,
	agentName = null,
	status,
	deferReconnectNotice = false,
	failure,
	awaitingHydration,
	hydrationProven = true,
	historyReadPending = false,
	stale = false,
	staleIndicatorDelayMs = STALE_INDICATOR_DELAY_MS,
	paintRunning = false,
	restoredScroll = null,
	initialSnapshotInHand = false,
	paintComplete = null,
	remote = false,
	missing = false,
	missingTemporary = false,
	accessEnded = false,
	ownerDevice = null,
	sideConversation,
	attachmentScope,
	toolCanvasOwner,
	conversationId,
	labelPending,
	undelivered = null,
	undeliveredById,
	labelHoldLate,
	labelMarked,
	refusedAttachments = NO_REFUSALS,
	onReconnect,
	onStartNewChat,
}) => {
	/*
	 * WHETHER THIS MOUNT IS A TRACED CONVERSATION SWITCH, read once at the pane's
	 * own mount: a click named this conversation and its open trace is still
	 * open (`isTracedSwitchMount`). Its first commit runs inside the click task
	 * (or the snapshot-fold task of a deferred mount), so the forced geometry of
	 * the opening scroll work (`useScrollPaging`'s mount baseline and tail snap,
	 * `restoreReader`) is moved out of that task into the next animation frame -
	 * whose callback still runs BEFORE that frame's style/layout/paint, so the
	 * first painted frame is unchanged while the switch task stops paying a
	 * synchronous layout of the fresh pane. Every other mount (restored window,
	 * side pane, tests) keeps the synchronous layout effect byte-for-byte.
	 */
	const switchMount = useRef<boolean | null>(null);
	if (switchMount.current === null)
		switchMount.current = isTracedSwitchMount(
			pagingSessionId ?? frontend?.session_id ?? null,
		);
	// The pane's own subscription: the notices, status lines, and condensed bar
	// summaries below are translated and must repaint when the locale changes.
	// The value is also a `collapse` dependency because `collapsePlan` caches
	// translated segment summaries (`proseSummary`, `label`, `title`), so a pure
	// locale switch would otherwise leave a bar header in the old language.
	const locale = useI18nLocale();
	const capabilities = useDesktopCapabilities();
	const attachmentsCapable = desktopFeatureEnabled(
		capabilities.data,
		"session_attachments",
	);
	// A crash-recovered outcome has no durable row of its own, so it is
	// synthesized here rather than in the stream reducer: this is the layer that
	// decides what is renderable, and an anchor with nothing to hit-test is an
	// unread badge the user can never clear.
	// Anchors already synthesized for THIS conversation. Held in a ref because
	// the row must outlive the `unseen` flag that created it (see
	// `withRecoveredOutcome`), and reset per conversation so one session's
	// recovered outcome can never paint into another's transcript.
	const recovered = useRef<{ session: string | null; anchors: Set<string> }>({
		session: null,
		anchors: new Set(),
	});
	const sessionId = frontend?.session_id ?? null;
	/*
	 * THE CONVERSATION KEY THE READER'S STORES ARE KEYED BY (operator report,
	 * 2026-10-21). `frontend` is null until the owner publishes a snapshot AND
	 * again for the whole of a reconnect (`use-canonical-session`'s gap arm sets
	 * `frontend: null` deliberately, so the pane stops claiming a state it cannot
	 * prove). Reading the stores off the RAW id therefore swapped their key to the
	 * empty bucket on every gap: the reader's expanded bars collapsed, the settle
	 * latch was dropped and re-armed, and both came back when the snapshot
	 * repopulated - a one-to-two-frame repaint of a conversation nobody changed.
	 *
	 * A STICKY id is the fix, and it is the one this file already uses one rung
	 * down for the fold registry (`foldSession`): a non-null id always wins, so a
	 * real switch still reads the NEW conversation's entries in its first paint,
	 * and a null frame leaves the key alone. A genuinely ended conversation still
	 * forgets its entries through `forgetWatchedRun`/`forgetTurnCollapseOpen`,
	 * which is an explicit event rather than an absent sample.
	 */
	const rawIdentity =
		pagingSessionId !== undefined ? (pagingSessionId ?? sessionId) : sessionId;
	const conversationKey = useRef(rawIdentity);
	if (rawIdentity !== null) {
		conversationKey.current = rawIdentity;
	} else if (pagingSessionId === null) {
		// Explicit navigation to New chat (`pagingSessionId === null` with no live
		// `sessionId`): clear sticky identity so `A -> New chat -> A` resets
		// windowing and episode state instead of carrying session A's window.
		// Callers omitting `pagingSessionId` (`undefined`) or keeping it non-null
		// across a reconnect `frontend: null` gap stay sticky.
		conversationKey.current = null;
	}
	const conversation = conversationKey.current;
	const transcriptEpoch = useRef(transcript.viewEpoch);
	transcriptEpoch.current = transcript.viewEpoch;
	const entriesRef = useRef<HTMLDivElement>(null);
	/** The measured content column, and the scope the selection toolbar acts in. */
	const contentRef = useRef<HTMLDivElement>(null);
	// Survives measurement revisions so an unchanged prefix is not rewritten.
	// Column and prompt identity still force a write across session switches.
	const sendFloorPrefix = useRef<{
		column: HTMLDivElement;
		promptKey: string;
		top: number;
		appliedMinHeight: string;
	} | null>(null);
	const startSlotRef = useRef<HTMLDivElement>(null);
	const mountAdapter = useRef<TranscriptMountAdapter | null>(null);
	const virtualCue = useRef<{
		enabled: boolean;
		entryIds: ReadonlyMap<string, readonly string[]>;
		order: ReadonlyMap<string, number>;
		slotElements?: ReadonlyMap<string, HTMLElement>;
	} | null>(null);
	const missingNotice = missingSessionNotice(
		missingTemporary,
		accessEnded,
		ownerDevice,
	);
	const [domWindowRequested] = useState(transcriptDomWindowEnabled);
	const [domWindowForced] = useState(transcriptDomWindowForced);
	const slotExtents = useRef(new Map<string, SlotExtent>());
	const slotElementsRef = useRef(new Map<string, HTMLElement>());
	const registerSlotElement = useCallback(
		(key: string, element: HTMLElement | null) => {
			if (element) slotElementsRef.current.set(key, element);
			else slotElementsRef.current.delete(key);
		},
		[],
	);
	// Track the scroll container's clientWidth via ResizeObserver rather than
	// reading `containerRef.current.clientWidth` inside render (which forces a
	// synchronous style/layout reflow during streaming updates).
	const containerWidthRef = useRef(810);
	useLayoutEffect(() => {
		const el = containerRef.current;
		if (!el) return;
		const syncWidth = () => {
			const width = el.clientWidth;
			if (width > 0) containerWidthRef.current = width;
		};
		syncWidth();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(syncWidth);
		observer.observe(el);
		return () => observer.disconnect();
	}, [containerRef]);
	const previousSlotPlan = useRef<{
		entries: EntryDescriptor[];
		byKey: Map<string, EntryDescriptor>;
		byRecordId: Map<string, EntryDescriptor>;
		heights: Map<string, number>;
		representations: Map<string, string>;
	}>({
		entries: [],
		byKey: new Map(),
		byRecordId: new Map(),
		heights: new Map(),
		representations: new Map(),
	});
	const rawRecords = useRef(transcript.records);
	rawRecords.current = transcript.records;
	const arrivalLedger = useRef<{
		session: string | null;
		/** The stated id the ledger was last seeded under (`foldIdentity.session`). */
		stated: string | null;
		epoch: number;
		rowEpoch: number;
		openingEcho: string | null;
		ids: Set<string>;
		feedReady: boolean;
		/** Survives promotion of a local echo to an owner row with the same id. */
		sentPrompt: string | null;
		echoCandidates: TranscriptState["echoCandidates"];
		checkedAsk?: SentAsk;
	} | null>(null);
	/*
	 * Whether this session/epoch has already committed painted rows to the DOM.
	 * Updated only in `useLayoutEffect` so cold-opened mid-turn transcripts (whose
	 * first history snapshot lands alongside the session id) never pass
	 * `enter={true}` to `WorkingLine`, while a subsequent live turn starting on an
	 * already-painted conversation does animate `WorkingLine` in.
	 */
	const workingLinePainted = useRef<{
		session: string | null;
		epoch: number;
		painted: boolean;
	}>({ session: null, epoch: -1, painted: false });
	/*
	 * The attachment scope: the caller's when it supplied one (the child
	 * reader), otherwise the live session with no child. One value, computed
	 * once, so no row can disagree with another about where its bytes come
	 * from.
	 */
	const mediaScope = useMemo<AttachmentScope | null>(
		() => attachmentScope ?? (sessionId ? { sessionId, childId: null } : null),
		[attachmentScope, sessionId],
	);
	const toolCanvas = useToolFileCanvas(
		mediaScope?.childId ? toolCanvasOwner : conversationId,
		mediaScope?.sessionId ?? conversationId,
		mediaScope?.childId,
		frontend?.session_id === conversationId ? frontend?.cwd : undefined,
	);
	// Hoist session-placement scans once per pane instead of per mounted UserRow
	// and BridgeIncomingRow (each previously scanned `state.sessions` on every
	// canonical-sessions store write).
	const conversationRemote = useCanonicalSessionsStore((state) =>
		conversationId
			? remoteOwnedId(state.sessions, state.placementFacts, conversationId)
			: false,
	);
	const conversationPlacementKnown = useCanonicalSessionsStore((state) => {
		if (!conversationId) return false;
		if (state.placementFacts[conversationId]?.locality) return true;
		return state.sessions.some(
			(row) => row.session_id === conversationId && row.locality !== undefined,
		);
	});
	const bridgeSessionId =
		mediaScope && !mediaScope.childId ? mediaScope.sessionId : null;
	const bridgeRemote = useCanonicalSessionsStore((state) =>
		bridgeSessionId
			? remoteOwnedId(state.sessions, state.placementFacts, bridgeSessionId)
			: false,
	);
	const checklist = useMemo(() => {
		if (!sessionId || mediaScope?.childId || conversationRemote || bridgeRemote)
			return null;
		return createChecklist(
			(change) =>
				desktopResult<ChecklistState>(
					change
						? { op: "sessions.checklist.set", sessionId, change }
						: { op: "sessions.checklist", sessionId },
				),
			undefined,
			`lop:checklist-live:${sessionId}`,
		);
	}, [sessionId, mediaScope?.childId, conversationRemote, bridgeRemote]);
	if (recovered.current.session !== conversation) {
		recovered.current = { session: conversation, anchors: new Set() };
	}
	const painted = useMemo(
		() =>
			withRecoveredOutcome(
				transcript,
				frontend?.attention,
				Boolean(frontend?.streaming),
				recovered.current.anchors,
			),
		[transcript, frontend?.attention, frontend?.streaming],
	);
	/*
	 * THE CROSS-SESSION FILTER: the single seam where the records a reader may
	 * SEE become the records this pane builds from. `hide` is the backend's
	 * `display.hide_cross_session`; default off means `visibleRecords` drops
	 * nothing and hands back the bare reference, so every downstream memo keeps
	 * its identity. Both consumers of the records read `shownRecords`: the row
	 * builder below, and the working line further down - that line derives from
	 * RECORDS (unlike the TUI's card-derived line), so an unfiltered list would
	 * still name a running `send`. The raw `transcript.records.length` gates
	 * below stay RAW on purpose: they answer "does this pane hold data", not
	 * "what does it paint", and a session whose only rows are hidden must not
	 * flip the pane's empty state.
	 *
	 * THE THIRD READING IS THE HOLD (first-paint audit, F10). `pending` is the
	 * window in which the option was LAST KNOWN ON and its answer is still in
	 * flight - the one window in which painting the records now would paint a
	 * peer receipt or a `send` row that the answer is about to remove. The
	 * records are withheld for it (`holdFiltering` below, at the three sites that
	 * paint from a conversation) and the read is filtered throughout, so the
	 * commit that ends the hold is the page's own: rows, hidden set and reading
	 * all correct together, nothing taken back. An operator whose option is off
	 * never reaches this state (`displayFlagReading`), which is what keeps the
	 * default path's first paint waiting for nothing.
	 */
	const crossSession = useCrossSessionVisibility();
	const hide = crossSession !== "visible";
	const holdFiltering = crossSession === "pending";
	/*
	 * ONE read of the rail setting for the whole transcript, handed to the rows as
	 * a boolean prop: the elected answer is the only row that consumes it, so a
	 * hook per assistant row would subscribe to the Settings query once per row
	 * for one fact (agent review round 1, R4).
	 */
	const answerRail = useTurnAnswerRail();
	/*
	 * THE AMBIGUOUS ARRIVAL HOLD (operator report 2026-12-30, form 2; the rule
	 * and its derivation live on `heldArrivalIds`). A live answer/tool row that
	 * arrives while a provisional echo has no journal coordinate cannot know
	 * which side of the echo it belongs on until its own coordinate (or the page
	 * carrying it) lands. It stays in `records` - ranking and every invariant
	 * are unchanged - and is left out of paint HERE, before the row projection,
	 * slots, extents and counts see it, so it reserves no space and flashes no
	 * placeholder. When the journal proves its side it appears once, in its
	 * final position; `HELD_ARRIVAL_MAX_MS` bounds the hold so a daemon that
	 * never states a coordinate cannot hide a row.
	 */
	const {
		journalMode,
		journalPeerSource,
		journalGeneration,
		journalCallOwners,
	} = transcript;
	const heldArrivalsRaw = useMemo(
		() =>
			heldArrivalIds(painted.records, {
				journalMode,
				journalPeerSource,
				journalGeneration,
				journalCallOwners,
			}),
		[
			painted.records,
			journalMode,
			journalPeerSource,
			journalGeneration,
			journalCallOwners,
		],
	);
	const [heldReleaseTick, setHeldReleaseTick] = useState(0);
	/*
	 * PER-ID HOLD BOOKKEEPING THAT SURVIVES A SESSION/VIEW FLIP (review round 1
	 * L2; round 2 R2-B1). Deadlines are fixed at an id's FIRST sighting, so
	 * streaming deltas cannot extend the hold - and both maps live ACROSS a
	 * `heldKey` change (the new-chat sessionId flip, a viewEpoch replace): the
	 * maps used to be wiped on a key change while the memo and the effect did
	 * not re-run, so a release written through the effect's captured old object
	 * was lost and a held row could stay hidden for whole seconds (designer's
	 * `probe-des2-second.json`: an answer in 0 of 552 frames). Ids leave the
	 * maps only when they leave `heldArrivalsRaw` (proven or gone) - the prune
	 * below - never by a wipe, and the memo now re-runs on `heldKey` so the
	 * timer is re-armed from the preserved deadlines.
	 */
	const heldStateRef = useRef<{
		deadlines: Map<string, number>;
		released: Set<string>;
	}>({ deadlines: new Map(), released: new Set() });
	const heldKey = `${sessionId ?? conversation ?? ""}:${transcript.viewEpoch}`;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `heldReleaseTick` re-reads the release sets after a hold deadline fires (see the effect below); `heldKey` re-runs the prune after a session/view flip so the identity below changes and the timer re-arms.
	const heldArrivals = useMemo<ReadonlySet<string>>(() => {
		const held = heldStateRef.current;
		for (const id of [...held.deadlines.keys()]) {
			if (!heldArrivalsRaw.has(id)) held.deadlines.delete(id);
		}
		for (const id of [...held.released]) {
			if (!heldArrivalsRaw.has(id)) held.released.delete(id);
		}
		if (heldArrivalsRaw.size === 0) return heldArrivalsRaw;
		const now = Date.now();
		const out = new Set<string>();
		for (const id of heldArrivalsRaw) {
			heldArrivalDeadline(held.deadlines, id, now, HELD_ARRIVAL_MAX_MS);
			if (!held.released.has(id)) out.add(id);
		}
		return out.size === 0 ? EMPTY_STRING_SET : out;
	}, [heldArrivalsRaw, heldReleaseTick, heldKey]);
	useEffect(() => {
		if (heldArrivals.size === 0) return;
		const held = heldStateRef.current;
		let next = Number.POSITIVE_INFINITY;
		for (const id of heldArrivals) {
			const deadline = held.deadlines.get(id);
			if (deadline !== undefined && deadline < next) next = deadline;
		}
		if (!Number.isFinite(next)) return;
		const timer = setTimeout(
			() => {
				// Read the CURRENT ref: the effect captured the object alive when it
				// ran, and a release written through a stale object would be lost.
				const current = heldStateRef.current;
				let changed = false;
				for (const id of heldArrivalDue(current.deadlines, Date.now())) {
					if (current.released.has(id)) continue;
					current.released.add(id);
					changed = true;
				}
				if (changed) setHeldReleaseTick((tick) => (tick + 1) % 1_000_000);
			},
			Math.max(0, next - Date.now()),
		);
		return () => clearTimeout(timer);
	}, [heldArrivals]);
	const visibleJournal = useMemo(() => {
		const visible = visibleRecords(painted.records, hide);
		if (heldArrivals.size === 0) return visible;
		const filtered = visible.filter((record) => !heldArrivals.has(record.id));
		return filtered.length === visible.length ? visible : filtered;
	}, [painted.records, hide, heldArrivals]);
	// Scope the acknowledgement before projecting: it may distinguish a
	// real Other submission from a chat settlement even on an unchanged page.
	const askSession = inlineAskFeed?.sessionId ?? sessionId;
	const accepted = inlineAskFeed?.sent;
	const sentAsk =
		accepted &&
		accepted.sessionId === askSession &&
		accepted.sessionId === conversation &&
		accepted.viewEpoch === transcript.viewEpoch
			? accepted
			: undefined;
	const forkedAt = transcript.fork?.reached ? transcript.fork.at : undefined;
	const previousRows = useRef<TranscriptRows | null>(null);
	const { projection, previous } = useMemo(() => {
		const previous = previousRows.current;
		const projection = projectTranscriptRows(
			visibleJournal,
			previous,
			sentAsk,
			forkedAt,
		);
		previousRows.current = projection;
		return { projection, previous };
	}, [visibleJournal, sentAsk, forkedAt]);
	const { rows, shown: shownRecords } = projection;
	// Use the full loaded history, before paging or relocating a live Ask card:
	// its durable receipt still belongs to the original exchange.
	const selectResponseStamps = useMemo(createResponseStampSelector, []);
	const responseStamps = selectResponseStamps(visibleJournal, painted.records);
	const askRoute = conversationId ?? askSession;
	const committedAsks = useRef<{
		route: string | null;
		session: string;
		epoch: number;
		cards: InlineAskLayout["queueCards"];
	} | null>(null);
	const askLayout = useMemo(() => {
		const previous = committedAsks.current;
		const ownFeed = askSession && (!sessionId || sessionId === askSession);
		return projectInlineAsks(
			(ownFeed &&
				inlineAskFeed?.items.filter(
					(item) => item.target.sessionId === askSession,
				)) ||
				[],
			shownRecords,
			ownFeed &&
				previous?.route === askRoute &&
				previous.session === askSession &&
				previous.epoch === transcript.viewEpoch
				? previous.cards
				: undefined,
			projection.hasAskResponse,
		);
	}, [
		askRoute,
		askSession,
		inlineAskFeed,
		sessionId,
		shownRecords,
		projection.hasAskResponse,
		transcript.viewEpoch,
	]);
	const prevInlineBoundaryRef = useRef<ReadonlySet<string>>(EMPTY_STRING_SET);
	const inlineBoundaryAfter = useMemo<ReadonlySet<string>>(() => {
		if (askLayout.after.size === 0) {
			prevInlineBoundaryRef.current = EMPTY_STRING_SET;
			return EMPTY_STRING_SET;
		}
		const prev = prevInlineBoundaryRef.current;
		if (prev.size === askLayout.after.size) {
			let same = true;
			for (const key of askLayout.after.keys()) {
				if (!prev.has(key)) {
					same = false;
					break;
				}
			}
			if (same) return prev;
		}
		const next = new Set(askLayout.after.keys());
		prevInlineBoundaryRef.current = next;
		return next;
	}, [askLayout.after]);
	// `loadingOlder` is deliberately NOT part of this gate any more.
	//
	// The acknowledgement asks one question: can the reader actually see the
	// completed anchor row? `useCompletionView` answers it by hit-testing that
	// row, which is a direct measurement and is honest on any frame, including
	// one where history is mounting above. Loading older rows is at the far end
	// of the transcript from the anchor and was only ever a proxy for "layout is
	// in flux".
	//
	// Under click-driven paging that proxy was harmless because it flipped twice
	// per reader decision. Under scroll-driven paging it flips per revealed page,
	// and every flip re-runs this effect: the poll interval is torn down and
	// rebuilt and the `acknowledged` latch inside it is lost, so a reader
	// scrolling back through history would leave a completion unacknowledged that
	// they had been looking at the whole time.
	useCompletionView(frontend, status === "live", containerRef, waiting);
	const rowsArePureAssistantDelta = useMemo(() => {
		const prev = previous?.rows ?? [];
		const next = projection.rows;
		let pureDelta = prev.length > 0 && prev.length === next.length;
		if (pureDelta) {
			// Only the tail can differ on a proven patch. Still check it: a
			// new inline widget, for example, is not a pure prose delta.
			const start =
				previous?.turnPartition === projection.turnPartition
					? next.length - 1
					: 0;
			for (let i = start; i < next.length; i += 1) {
				if (prev[i] === next[i]) continue;
				if (!isPureAssistantProseDelta(prev[i], next[i])) {
					pureDelta = false;
					break;
				}
			}
		}
		return pureDelta;
	}, [previous, projection]);
	// First Send paints before create, and create can name the pane before its
	// snapshot. Those echoes belong to this pane but cannot authorize a read.
	// A peer or a snapshot for a different selection owns neither input.
	const railBlocked =
		remote ||
		conversationRemote ||
		transcript.journalPeerSource ||
		(sessionId !== null &&
			pagingSessionId !== undefined &&
			pagingSessionId !== sessionId);
	const checkpoints = useCheckpoints(
		railBlocked ? "" : (sessionId ?? ""),
		railBlocked ? undefined : rows,
		rowsArePureAssistantDelta,
		transcript.oldestId,
		undelivered?.recordId,
	);
	/*
	 * WHICH ROWS OPEN AN AGENT TURN, derived from the same list the render walk
	 * consumes (`agentTurnHeads`, whose header carries the operator request and
	 * the D11 constraints the mark keeps). Its own memo because it is a fact
	 * about the LIST: `buildRows`' contract is one record's own frames, and a
	 * per-record flag would be a second spelling of the partition `runsOf` owns.
	 *
	 * GATED ON THE PICTURE (review round 1, R-5). With no picture to draw, the set
	 * is only ever asked `has` and always answers false - but computing it is a
	 * full `walkTurns` pass over every row, and `rows` changes on every streamed
	 * token. A picture-less agent is the common case and the one D11 left
	 * untouched, so it pays nothing: the empty set is the same render.
	 */
	/*
	 * A picture or the plate of a claimed picture holds a box on every head; with
	 * no mark (every pictureless agent) the set is empty and no head draws
	 * anything (see `message-avatar.tsx`).
	 */
	const hasMark = agentMark !== null;
	const prevTurnHeadsRef = useRef<{
		hasMark: boolean;
		heads: ReadonlySet<string>;
	} | null>(null);
	const turnHeads = useMemo(() => {
		if (!hasMark) {
			prevTurnHeadsRef.current = { hasMark: false, heads: NO_TURN_HEADS };
			return NO_TURN_HEADS;
		}
		const prev = prevTurnHeadsRef.current;
		if (prev?.hasMark && rowsArePureAssistantDelta) return prev.heads;
		const next = agentTurnHeads(rows);
		prevTurnHeadsRef.current = { hasMark: true, heads: next };
		return next;
	}, [rows, hasMark, rowsArePureAssistantDelta]);
	const avatarSize = parseAgentAvatarSize(
		useUiPreferencesStore((state) => state.agentAvatarSize),
	);
	const markHeight = turnMarkHeight(avatarSize);
	/*
	 * WHICH STOPPED SOUND CALLS HAVE ALREADY SETTLED (design D7, UX U9).
	 *
	 * A terminal settlement can arrive as its OWN journal row (`audio_settle_v1`)
	 * rather than as fields on the call's details, so the card that asked
	 * "Checking for settlement" never learns the answer and goes on claiming the
	 * check beside the receipt. The link is order, not identity: the settle row
	 * is appended after the call it settles, so it binds every sound call since
	 * the previous settlement - and a row that reaches the transcript at all has
	 * passed the reducer's terminal gate (`audio_settle_v1` rows with nothing to
	 * say are dropped there), which is what makes "seen" mean "settled".
	 *
	 * A Set of ids rather than a per-row fact threaded through buildRows: the
	 * derivation is a fact about the LIST, and buildRows' memo contract is about
	 * one record's own frames.
	 */
	const prevSettledSoundRef = useRef<ReadonlySet<string> | null>(null);
	const settledSoundRowIds = useMemo<ReadonlySet<string>>(() => {
		if (rowsArePureAssistantDelta && prevSettledSoundRef.current !== null) {
			return prevSettledSoundRef.current;
		}
		let settled: Set<string> | null = null;
		let awaiting: string[] | null = null;
		for (const row of rows) {
			const record = row.record;
			if (record.kind === "tool" && isSoundGenTool(record.toolName)) {
				awaiting ??= [];
				awaiting.push(record.id);
			} else if (
				record.kind === "custom" &&
				record.customType === "audio_settle_v1" &&
				awaiting !== null &&
				awaiting.length > 0
			) {
				settled ??= new Set();
				for (const id of awaiting) settled.add(id);
				awaiting = null;
			}
		}
		const next = settled ?? EMPTY_STRING_SET;
		prevSettledSoundRef.current = next;
		return next;
	}, [rows, rowsArePureAssistantDelta]);
	/*
	 * The jump's read of the row model BETWEEN awaits. `ensureReachable`'s
	 * callbacks run after frame waits and page loads, so they must see the
	 * model as it is then rather than as this render closed over it.
	 */
	const rowsRef = useRef(rows);
	rowsRef.current = rows;
	// Windowing: newest rows first. The window widens when the reader nears the
	// top, and resets when the transcript is replaced (session switch/clear).
	//
	// THE RESET IS A RENDER-PHASE ADJUSTMENT, NOT AN EFFECT, and that is a
	// measurement rather than a preference (operator report, 2026-09-26: "no
	// jitter where things seem to load at different times"). As an effect it
	// landed one commit AFTER the new transcript's first paint, so a switch into
	// a long conversation painted the window inherited from the previous one and
	// then dropped to the newest sixty - measured on the cached-switch sequence,
	// the first painted frame held all 106 fetched rows and the next commit
	// trimmed it (`scr` extent 8,315.6 -> 4,864.2 px, all of it above the fold,
	// and a second paint all the same). Adjusting the state during render
	// re-renders before the browser paints (React's "adjusting state when a prop
	// changes"), so the first frame of a conversation is already the windowed
	// one. Clause H's reason is unchanged: without a reset, opening a long
	// conversation and then a short one leaves the short one mounting every row
	// it has, and the paging state would be reasoning about a window that
	// belongs to the previous transcript.
	const [windowSession, setWindowSession] = useState(conversation);
	const [windowEpoch, setWindowEpoch] = useState(transcript.viewEpoch);
	// A cached reader names a row already in memory. Size the model window
	// for it on the first pass, not after mounting a throwaway tail. Count
	// painted rows, not raw record indices (empty assistant rows are absent).
	const [windowSize, setWindowSize] = useState(() => {
		const index = restoredRowIndex(rows, restoredScroll);
		return index < 0 ? WINDOW : Math.max(WINDOW, rows.length - index);
	});
	/*
	 * THE SEEDED-SWITCH FIRST-COMMIT ROW BUDGET (see `SWITCH_FIRST_PAINT_ROWS`).
	 *
	 * Read once at the pane's own mount, like `switchMount`: only the traced
	 * switch whose snapshot was already in hand at the mount (the prewarmed
	 * replay) commits its rows inside the click task. A deferred mount whose
	 * snapshot folds later, and every untraced or non-seeded mount, keep their
	 * existing first commit. The budget holds for the first commit and is spent
	 * in the first task after that frame's paint (the layout effect below).
	 */
	const seededSwitchMount = useRef<boolean | null>(null);
	if (seededSwitchMount.current === null)
		seededSwitchMount.current =
			switchMount.current === true && initialSnapshotInHand;
	const [switchFirstPaintSpent, setSwitchFirstPaintSpent] = useState(false);
	const switchFirstPaintPending =
		seededSwitchMount.current === true && !switchFirstPaintSpent;
	// Oldest row mounted in the last committed view for this `(conversation,
	// viewEpoch)`. Used during render to retain already-visible turns when new
	// rows append at the tail or expand in-window, without swallowing rows
	// prepended before the anchor by `loadOlder`.
	const mountedAnchorRef = useRef<{
		conversation: string | null;
		viewEpoch: TranscriptState["viewEpoch"];
		startId: string | null;
		index: number;
		total: number;
	}>({
		conversation,
		viewEpoch: transcript.viewEpoch,
		startId: null,
		index: 0,
		total: 0,
	});
	/* The completion walk's budget, KEYED BY THE RUN it is walking (1b/B): the
	 * run under the window's top edge owns the pages spent on it, so a
	 * conversation that outlives its first walk can still complete the bars of
	 * turns that settle later. See `alignWalkStateFor` and the effect below. */
	const alignWalk = useRef(initialAlignWalkState());
	/* The settle announcement's own memory — see the effect beside the collapse
	 * plan. `keys` are the bars already stated (or absorbed silently, when they
	 * were window-entered rather than settled); `rowIds` are every row the
	 * PREVIOUS pass's plan held, which is what tells a settle from a reveal. */
	const announcedPlan = useRef<{
		keys: Set<string>;
		rowIds: Set<string>;
		viewEpoch: TranscriptState["viewEpoch"];
		identity: InternalEpisodeIdentitySnapshot;
	} | null>(null);
	let activeWindowSize = windowSize;
	let resetWindow = false;
	if (
		(windowSession !== null && windowSession !== conversation) ||
		windowEpoch !== transcript.viewEpoch
	) {
		setWindowSession(conversation);
		setWindowEpoch(transcript.viewEpoch);
		setWindowSize(WINDOW);
		activeWindowSize = WINDOW;
		alignWalk.current = initialAlignWalkState();
		announcedPlan.current = null;
		mountedAnchorRef.current = {
			conversation,
			viewEpoch: transcript.viewEpoch,
			startId: null,
			index: 0,
			total: 0,
		};
		resetWindow = true;
	} else if (windowSession !== conversation) {
		// Adopting the first non-null id (mount / draft admission) keeps the
		// current window intact instead of unloading visible rows.
		setWindowSession(conversation);
	}
	if (!resetWindow && !missing && !holdFiltering && rows.length > 0) {
		const anchor = mountedAnchorRef.current;
		if (
			anchor.startId !== null &&
			anchor.viewEpoch === transcript.viewEpoch &&
			(anchor.conversation === conversation || anchor.conversation === null)
		) {
			const startIdx = findMountedAnchorIndex(
				rows,
				anchor.startId,
				anchor.index,
				anchor.total,
			);
			if (startIdx >= 0) {
				const retainedSize = rows.length - startIdx;
				const cappedTarget = Math.min(
					retainedSize,
					Math.max(activeWindowSize, MAX_LIVE_TAIL_WINDOW),
				);
				if (cappedTarget > activeWindowSize) {
					setWindowSize(cappedTarget);
					activeWindowSize = cappedTarget;
				}
			}
		}
	}
	/*
	 * THE FOLD-OPEN REGISTRY, keyed to the conversation and reset the same
	 * render-phase way (operator report, 2026-09-27). It lives HERE rather than
	 * on each `TraceFold` because a fold's React identity is its key - the first
	 * row of its run - and the render window's leading edge walks through runs as
	 * rows arrive, remounting them; `fold-open.ts`'s header carries the measured
	 * walk and the migration the registry performs. `sessionId` is the
	 * transcript's own conversation identity, the same value the window above
	 * resets on, so the two cannot disagree about a switch.
	 *
	 * THE IDENTITY IS STICKY ACROSS A NULL, and that is the report's own failure
	 * class one layer down: the reconnect gap arms null `frontend` outright, so a
	 * registry keyed on `sessionId` alone would close every fold the reader opened
	 * on every reconnect. The last STATED id is held until a different one
	 * arrives - a gap keeps the conversation, a switch changes it.
	 */
	/*
	 * `foldIdentity.key` is what the row list and the stores below are keyed on;
	 * a new chat's null id learning its first stated id keeps it (Q1, see
	 * `foldIdentityFor`), so the snapshot that names the session does not remount
	 * the echo the press just painted.
	 */
	const foldIdentity = useRef<FoldIdentity | null>(null);
	// A warm draft's bridge can be replaced by a different id at create.
	// Only the selected session can name this new conversation; treating the
	// bridge as its first id remounts the rising prompt on the real snapshot.
	const statedSession =
		pagingNewSession &&
		pagingSessionId !== undefined &&
		pagingSessionId !== sessionId
			? null
			: sessionId;
	foldIdentity.current = foldIdentityFor(foldIdentity.current, statedSession);
	const foldKey = foldIdentity.current.key;
	const foldSession = useRef(sessionId);
	foldSession.current = foldIdentity.current.session;
	const viewState = useRef({
		session: foldKey,
		store: new TranscriptViewState(),
	});
	if (viewState.current.session !== foldKey)
		viewState.current = {
			session: foldKey,
			store: new TranscriptViewState(),
		};
	/*
	 * THE READER'S EXPANSION OF TURN BARS, per conversation. The store is a
	 * sibling of the paint cache (`shared/store/turn-collapse-open.ts`) so the
	 * state survives the window's edge walking past a bar and a switch away and
	 * back; a reload arrives at the shipped default (collapsed) by design. The
	 * render-phase adjustment mirrors the window reset above and for the same
	 * reason: a switch must read the NEW conversation's set in its first paint,
	 * not one commit later. `openRuns` is the readable copy; every write goes
	 * through the store so the two cannot drift.
	 */
	/*
	 * The collapse's own liveness and open-run set, for the WIDEN's paint count
	 * (loader-continuity 1b). `widen()` runs from an input event long after the
	 * render that computed them, and it must count the same rows the render pass
	 * paints: a run the reader has opened shows its rows, and the newest run
	 * while a turn is being written never collapses. Read through a ref rather
	 * than added to `widen`'s dependency list, because `widen` is consumed by
	 * the paging hook and a new identity per render would re-create it (and the
	 * hook's refs) for a value that only an event reads - the same reason
	 * `rowsRef` exists.
	 *
	 * `mode` rides in the SAME ref for the same reason, and it is the reader's
	 * display mode (M1/Q1): the count below and the plan the list paints from must
	 * read ONE mode, or the step measures a paint the reader is not looking at.
	 * The value is the PARSED one (`parseTranscriptDisplayMode`, the read-side
	 * judge this component already uses at the plan below) rather than the raw
	 * store value, and it is kept out of `widen`'s dependency list for the reason
	 * above: a mode change is a re-render, not a new callback identity.
	 */
	const widenInputs = useRef<{
		live: boolean;
		openRuns: ReadonlySet<string> | undefined;
		inlineBoundaryAfter?: ReadonlySet<string>;
		/** The reader's mode, for the widen's paint count (see this ref's note). */
		mode: TranscriptDisplayMode;
		/** The paging state's `hasMore`, for the widen's paint count (R2-3). */
		hasMore: boolean;
		/**
		 * The settlement latch (operator report, 2026-10-16), threaded like
		 * `live`/`openRuns` so the widen's painted count reads the plan the render
		 * actually paints (`collapsePlan`'s `watchedRunId` option owns the
		 * account of what it is for).
		 */
		watchedRunId: string | null;
		/**
		 * The size the reader is LOOKING at (`alignSize`, the snap's output), which is
		 * the widen's measuring baseline (agent review round 1, R1-1): the raw
		 * `windowSize` can be far smaller than what is mounted, and a search measured
		 * from the raw number compares windows the render never painted. A ref for the
		 * same reason as the two above — `widen` runs from an input event long after
		 * the render that computed this, and adding it to the callback's dependencies
		 * would re-create the hook's refs on every mount change.
		 */
		mounted: number;
	}>({
		live: false,
		openRuns: undefined,
		mode: DEFAULT_TRANSCRIPT_DISPLAY_MODE,
		watchedRunId: null,
		hasMore: false,
		mounted: 0,
	});
	// One previous loaded plan, bounded across ALL episodes. This is identity
	// evidence only; openRuns/the existing store remain the sole disclosure owner.
	const internalEpisodeKeys = useRef<{
		sessionId: string | null;
		viewEpoch: number | undefined;
		evidence: InternalEpisodeIdentitySnapshot;
		priorQgTailKeys: Map<
			string,
			{ key: string; segmentIds: readonly string[] }
		>;
		priorQgMountKeys: Map<string, string>;
	}>({
		sessionId: conversation,
		viewEpoch: transcript.viewEpoch,
		evidence: captureInternalEpisodeIdentity([], new Set()),
		priorQgTailKeys: new Map(),
		priorQgMountKeys: new Map(),
	});
	// A changed clear epoch invalidates evidence; an unchanged epoch proves
	// NOTHING about hydration, adoption, row order or segmentation continuity.
	if (
		internalEpisodeKeys.current.sessionId !== conversation ||
		internalEpisodeKeys.current.viewEpoch !== transcript.viewEpoch
	)
		internalEpisodeKeys.current = {
			sessionId: conversation,
			viewEpoch: transcript.viewEpoch,
			evidence: captureInternalEpisodeIdentity([], new Set()),
			priorQgTailKeys: new Map(),
			priorQgMountKeys: new Map(),
		};
	const [openRuns, setOpenRuns] = useState<ReadonlySet<string>>(() =>
		expandedRunsOf(conversation),
	);
	const [openRunsSession, setOpenRunsSession] = useState(conversation);
	const [openRunsEpoch, setOpenRunsEpoch] = useState(transcript.viewEpoch);
	if (openRunsSession !== conversation) {
		setOpenRunsSession(conversation);
		setOpenRunsEpoch(transcript.viewEpoch);
		setOpenRuns(expandedRunsOf(conversation));
	} else if (openRunsEpoch !== transcript.viewEpoch) {
		// An explicit clear invalidates reader ownership as well as alias evidence.
		// Stable seg anchors can recur after the clear; retaining their old open
		// bit would silently resurrect an expansion. An unchanged epoch proves no
		// source transition and never reaches this branch (R3 prepend regression).
		setOpenRunsEpoch(transcript.viewEpoch);
		if (
			typeof transcript.viewEpoch === "number" &&
			transcript.viewEpoch > (openRunsEpoch ?? 0)
		) {
			forgetTurnCollapseOpen(conversation);
			setOpenRuns(new Set());
		}
	}
	/*
	 * THE SETTLE LATCH, readable per conversation (`shared/store/turn-collapse-watched.ts`).
	 * Derived synchronously during render right after `rowsKey` / `paneIsLive`
	 * (below) so tail growth never paints a 1-frame collapsed flash before an
	 * effect catches up.
	 */
	const [watchedState, setWatchedState] = useState<{
		session: string | null;
		seen: boolean;
		tailId: string | null;
		watchedRun: string | null;
	}>(() => ({
		session: conversation,
		seen: false,
		tailId: null,
		watchedRun: watchedRunOf(conversation),
	}));
	const setRunOpen = useCallback(
		(runKey: string, open: boolean) => {
			setOpenRuns(writeRunExpanded(conversation, runKey, open));
		},
		[conversation],
	);
	/*
	 * Where the pressed bar sat when the reader pressed it, and the bar lookup the
	 * press and its layout effect share. The rule these serve - a pressed bar stays
	 * where it was pressed, and its write goes out acknowledged to the paging hook
	 * - is stated at the effect that spends them.
	 */
	const pressedBar = useRef<{
		id: string;
		top: number;
		closing?: boolean;
	} | null>(null);
	const pressedTodo = useRef<{
		button: HTMLButtonElement;
		top: number;
		handoff: boolean;
	} | null>(null);
	/*
	 * Found by comparing the attribute rather than by a selector: a record id is
	 * arbitrary text, and escaping it for a selector is a second thing to get wrong
	 * (and `CSS.escape` is absent from the test DOM).
	 */
	const barFor = useCallback(
		(id: string): Element | null => {
			const bars = containerRef.current?.querySelectorAll(
				"[data-turn-summary]",
			);
			for (const bar of bars ?? []) {
				if (bar.getAttribute("data-record-id") === id) return bar;
			}
			return null;
		},
		[containerRef],
	);
	const SPAN_LOADING_DEBOUNCE_MS = 100;
	type SpanExpandStatus = "loading" | "retrying" | "loading-more" | "error";
	const [spanStatus, setSpanStatus] = useState<
		Record<string, SpanExpandStatus>
	>({});
	const spanStatusRef = useRef(spanStatus);
	spanStatusRef.current = spanStatus;
	const spanLoadingTimersRef = useRef(
		new Map<string, ReturnType<typeof setTimeout>>(),
	);
	const spanRequestTokenRef = useRef(new Map<string, number>());
	const spanAutoRequestedRef = useRef(new Set<string>());
	const collapseRef = useRef<CollapsePlan | null>(null);
	const transcriptRef = useRef(transcript);
	transcriptRef.current = transcript;
	// Read only the open preview's records from the existing index. Passing the
	// transcript itself would invalidate the memoised rail on every token.
	const getResidentRecord = useCallback((id: string) => {
		const { index, records } = transcriptRef.current;
		const position = index.get(id);
		return position === undefined ? undefined : records[position];
	}, []);

	useEffect(() => {
		void conversation;
		void transcript.viewEpoch;
		for (const timer of spanLoadingTimersRef.current.values()) {
			clearTimeout(timer);
		}
		spanLoadingTimersRef.current.clear();
		spanRequestTokenRef.current.clear();
		spanAutoRequestedRef.current.clear();
		setSpanStatus({});
	}, [conversation, transcript.viewEpoch]);

	useEffect(() => {
		const timers = spanLoadingTimersRef.current;
		return () => {
			for (const timer of timers.values()) clearTimeout(timer);
			timers.clear();
		};
	}, []);

	const requestSpanExpand = useCallback(
		(
			firstId: string,
			spanStartId: string,
			spanEndId: string,
			afterId?: string,
			trigger: "open" | "retry" | "more" = "open",
			beforeAutoCommit?: () => void,
		) => {
			if (!onExpandSpan) return;
			spanAutoRequestedRef.current.add(spanStartId);
			const token = (spanRequestTokenRef.current.get(spanStartId) ?? 0) + 1;
			spanRequestTokenRef.current.set(spanStartId, token);
			const existingTimer = spanLoadingTimersRef.current.get(spanStartId);
			if (existingTimer !== undefined) {
				clearTimeout(existingTimer);
				spanLoadingTimersRef.current.delete(spanStartId);
			}
			// Reserve the 100 ms loading debounce strictly for opening a closed bar.
			// Explicit `Retry` / `Show N more steps` presses enter an immediate
			// in-flight state (`retrying` / `loading-more`) so the pressed `<Button>`
			// stays mounted and focused with `aria-disabled` + `aria-busy` instead of
			// flashing blank during a 100 ms gap.
			if (trigger === "retry" || trigger === "more") {
				const immediate: SpanExpandStatus =
					trigger === "retry" ? "retrying" : "loading-more";
				setSpanStatus((current) =>
					current[spanStartId] === immediate
						? current
						: { ...current, [spanStartId]: immediate },
				);
			} else {
				setSpanStatus((current) => {
					if (current[spanStartId] === undefined) return current;
					const next = { ...current };
					delete next[spanStartId];
					return next;
				});
				const timer = setTimeout(() => {
					spanLoadingTimersRef.current.delete(spanStartId);
					if (spanRequestTokenRef.current.get(spanStartId) !== token) return;
					setSpanStatus((current) =>
						current[spanStartId] === "loading"
							? current
							: { ...current, [spanStartId]: "loading" },
					);
				}, SPAN_LOADING_DEBOUNCE_MS);
				spanLoadingTimersRef.current.set(spanStartId, timer);
			}

			const captureAnchor = () => {
				// A deliberate reopen can join an outstanding automatic flight.
				// Only the latest trigger gets to choose its anchor.
				if (spanRequestTokenRef.current.get(spanStartId) !== token) return;
				if (beforeAutoCommit) return beforeAutoCommit();
				const bar = barFor(firstId);
				if (bar) {
					if (containerRef.current) releaseTailPin(containerRef.current);
					pressedBar.current = {
						id: firstId,
						top: bar.getBoundingClientRect().top,
					};
				}
			};
			void onExpandSpan(spanStartId, spanEndId, afterId, captureAnchor)
				.then(() => {
					const pending = spanLoadingTimersRef.current.get(spanStartId);
					if (pending !== undefined) {
						clearTimeout(pending);
						spanLoadingTimersRef.current.delete(spanStartId);
					}
					if (spanRequestTokenRef.current.get(spanStartId) !== token) return;
					setSpanStatus((current) => {
						if (current[spanStartId] === undefined) return current;
						const next = { ...current };
						delete next[spanStartId];
						return next;
					});
				})
				.catch(() => {
					const pending = spanLoadingTimersRef.current.get(spanStartId);
					if (pending !== undefined) {
						clearTimeout(pending);
						spanLoadingTimersRef.current.delete(spanStartId);
					}
					if (spanRequestTokenRef.current.get(spanStartId) !== token) return;
					setSpanStatus((current) =>
						current[spanStartId] === "error"
							? current
							: { ...current, [spanStartId]: "error" },
					);
				});
		},
		[barFor, containerRef, onExpandSpan],
	);

	const total = rows.length;
	// What the working line says, and which phase it is timing. The derivation
	// (and its copy contract, including the one branch this app drives from its
	// own admitted send rather than from a frame) lives in
	// `working-line-model.ts`; this is only the memo that keeps it off the
	// per-token path.
	const paneUnavailable = canonicalTranscriptTerminal({
		status,
		failure,
		missing,
		/*
		 * A stale pane is terminal because it has not painted the run above it.
		 * The paint cache's `busy` flag is the exception that proves it: the
		 * cache DID paint that run's last durable rows and says a turn was in
		 * flight, so the line is the honest claim for the revalidate window and
		 * the snapshot withdraws it if the turn has ended. Without it a return
		 * to a running session reads as idle (UX review, 2026-11-12, U2).
		 */
		stale: stale && !paintRunning,
	});
	const paneWorking = useMemo(
		() =>
			// One input builder for this claim's two readers - this rung and the
			// composer's hint (`workingLineInputFor`, `working-line-model.ts`).
			// The builder is shared; the record lists handed to it are not: this
			// rung reads the cross-session filter's `shownRecords`, while the
			// composer's hint still reads the raw records (`chat-content.tsx`).
			// Only a tail answer can retire the fallback phase. A hidden
			// continuation must not make an earlier answer look current.
			deriveWorkingLine(
				workingLineInputFor({
					/*
					 * THE CACHED PAINT'S CLAIM IS AN INPUT, not a second derivation: a return to
					 * a session that was running when the reader left must not paint idle chrome
					 * for the length of the revalidate (UX review, 2026-11-12, U2). The rows
					 * cannot say it - the in-flight ones are dropped on write - so the cache
					 * carries the one bit, and the snapshot withdraws it by clearing
					 * `paintRunning` in the commit that replaces the rows.
					 */
					waiting: waiting || paintRunning,
					// The pass is the transcript's own fact, read here rather than
					// latched in this view: one source for the rung and the composer's
					// hint (see `transcript-reducer`'s `compacting`).
					compacting: transcript.compacting,
					// The phase's own start, so the clock times the PASS rather than this
					// component's mount - and so the frame is a picture of the state
					// instead of the shutter's timing (design round 2, D3).
					compactingSince: transcript.compactingSince,
					// The producer's OWN phase and its zero, off the frontend state that
					// rode in with the snapshot. This is the half a resumed pane cannot
					// derive from its own records (`thinking` has no tool row behind it at
					// all), and it is used only when the producer's phase equals the one
					// derived here - the gate lives in `deriveWorkingLine`, once, because
					// the comparison needs the derived phase.
					foldedPhase: frontend?.activity_phase,
					foldedPhaseStartedAt: frontend?.activity_phase_started_at,
					starting,
					startingAfterId,
					startingSession,
					cloudWait,
					startingSince,
					stopping: stopping === true,
					// The disputed idle's clock-withhold (U9): one fact with the
					// composer's sentence, folded from the notice's kind in the page
					// and handed to the SAME derivation both surfaces read, so the
					// rung's number and the sentence cannot disagree about whether
					// the pane can vouch for a duration.
					idleDisputed: idleDisputed === true,
					/*
					 * AND THE CACHED CLAIM WEARS NO CLOCK (design round 1, D1). The paint's
					 * `busy` bit says a turn was running, not when it started, so a number
					 * counted from this mount would be an invented age - `thinking 0s`
					 * ticking up, then jumping to the snapshot's true age. The label stands
					 * and only the number is withheld, the disputed idle's shape.
					 */
					// Withhold an invented 0s clock both while painting from the cache
					// (`stale`) and while carrying `paintRunning` across a cold/attaching
					// snapshot before `frontend.streaming` (`waiting`) settles live.
					clockWithheld: paintRunning && (stale || !waiting),
					hiddenTail: shownRecords.at(-1) !== painted.records.at(-1),
					gate,
					// The rung yields to a TERMINAL statement and not to a reconnect
					// (operator incident, 2026-10-07): a receipt gap drops the
					// authoritative frontend and the pane says "Reconnecting", but the
					// last reading still says the turn is running - and that is exactly
					// the window in which the reader must not lose the in-flight claim.
					// The predicate is the pane's own (`canonicalTranscriptTerminal`),
					// so the rung and the composer's hint cannot disagree about which
					// statements end a claim; see its doc for the full rule and
					// `reconnect-gap.stories.tsx`'s `RestoredRunning` for the frame.
					unavailable: paneUnavailable,
					records: shownRecords,
				}),
			),
		[
			waiting,
			transcript.compacting,
			// The phase's own start, read by the builder above: without it a pass
			// whose stamp changed while the claim did not would keep the old anchor.
			transcript.compactingSince,
			// Read by the builder above as the resumed rung's anchor. Spelled out as the
			// two fields rather than the `frontend` object, for the same reason the four
			// view flags are: a memo whose dep is the object re-derives on every frame
			// the stream repaints, which is the per-token path this memo exists to stay
			// off.
			frontend?.activity_phase,
			frontend?.activity_phase_started_at,
			starting,
			startingAfterId,
			startingSession,
			cloudWait,
			startingSince,
			stopping,
			// Read by the builder above (U9): a disputed idle arriving or retiring
			// moves the rung's clock cell, so it is a dep of this memo by the same
			// rule as `stopping`.
			idleDisputed,
			gate,
			paneUnavailable,
			stale,
			paintRunning,
			painted.records,
			shownRecords,
		],
	);

	/*
	 * IS A TURN BEING WRITTEN (or parked on a question)? The collapse's own
	 * liveness rule, derived ONCE here and read by the window's snap, the widen's
	 * paint count and the plan below. It is above them because the snap needs it:
	 * the completed-run allowance is for a SETTLED turn's bar, and mounting a run
	 * that is still streaming whole would put a live turn's whole prefix on screen
	 * — the cost the window exists to bound. See `snapWindowToRunBoundary`.
	 */
	const hasStartingInFlight = useMemo(
		() =>
			!paneUnavailable &&
			starting &&
			ownerInFlight(shownRecords, startingAfterId),
		[paneUnavailable, starting, shownRecords, startingAfterId],
	);
	const paneIsLive =
		(workingLine === undefined ? paneWorking : workingLine) !== null ||
		gate !== null ||
		hasStartingInFlight;
	/*
	 * Whether this pane has NO live feed: connecting, reconnecting or
	 * unavailable. Distinct from `paneIsLive` by exactly the gap, and NOT derived
	 * from `frontend` (agent review round 3): the run panel's child reader passes
	 * `frontend: null` for its whole life with `status: "live"`, so a null
	 * snapshot is not evidence of a gap - and the settle pass there really does
	 * end the turn. The status is the pane's own statement about its feed (see
	 * `use-canonical-session`'s reconnect arm), so it is the one that decides.
	 */
	const paneGap = status !== "live";
	const motionFeedReady = !paneGap && !awaitingHydration;

	/*
	 * WHETHER THE CACHED PAINT ANNOUNCES ITSELF YET (operator report, 2026-11-12).
	 *
	 * The rows are already readable when the indicator would appear, so the
	 * common return - snapshot inside the measured distribution - paints no
	 * loader at all, and a slow page still says what the view is. The remote
	 * variant is never held: for a peer's conversation whose history is unproven
	 * the wait IS the sync, and the pane has nothing readable to hold it for.
	 * See `use-stale-indicator-hold.ts` for the measurement behind the delay.
	 *
	 * ONLY THE CACHED PAINT'S OWN WINDOW (operator report, 2026-12-27: the caption
	 * reappeared in a conversation already loaded and in view after a later
	 * tool-call update, stood ~8 s, left, and came back). `stale` is true only
	 * while the rows came from THIS window's paint cache and ends in the commit
	 * the authoritative snapshot lands; every fact that outlives that snapshot -
	 * the stream reconnecting, a cold attach, a tail-repair walk behind a job
	 * result (`syncingLatest` on the session handle) - is a later sync of a
	 * conversation the reader is already looking at, and none of them is this
	 * caption's claim. The pane used to read that handle fact here, so every
	 * reconnect and every tail check repainted "Checking for new messages…" over
	 * a loaded view. Keep this gate on `stale`.
	 */
	const showStaleCaption = useStaleIndicatorHold(
		stale && !failure && !missing && transcript.records.length > 0,
		remote && !hydrationProven ? 0 : staleIndicatorDelayMs,
	);

	/*
	 * THE LIVE FOLD LATCH (operator report, 2026-10-21: job messages and
	 * responses "alternate between forcing the tool group open and then closing
	 * it back again").
	 *
	 * A fold is licensed by the run's TRAILING receipt stretch, a positional rule
	 * that is not monotonic under append: `[t1, j1, j2]` folds, the next call makes
	 * `[t1, j1, j2, t2]` fail the rule (the stretch has ended), and the next two
	 * job results fold it again - so the group opened and closed on every job
	 * response, with no reader action. The latch is the one fact the pure rule
	 * cannot carry: this pane has already PAINTED that run as a fold. It is read
	 * only while the turn is live (`foldRuns`'s `latchedFoldIds`), so a live group
	 * can only grow; the settled shape is still decided by the final rows alone,
	 * which is why the head-pair negatives (a settled `[peer, peer, tool]` stays
	 * ordinary rows) are unchanged. Reset per conversation and per clear epoch,
	 * like every other view registry here.
	 */
	/*
	 * The window's top edge lands on a RUN boundary, not a raw row count (the
	 * on-load fix, operator report 2026-09-28: a completed run the edge cut
	 * through could not collapse until the reader scrolled its head in). See
	 * `snapWindowToRunBoundary` for the rule and its bound. The snap is a pure
	 * derivation of `rows` and `windowSize` — no state, so nothing can race the
	 * first paint — and it composes with the widen steps below: a widened window
	 * snaps again, and the snapshot's own arrival snaps the first non-empty
	 * window without an effect.
	 */
	/*
	 * The run under the RAW window edge, computed ONCE (agent review round 2,
	 * R2-2): `windowTopRun` is a whole-store partition, and both the snap below and
	 * the walk's store confirmation read the same run. A streaming tail keeps
	 * that query valid until the window moves or the partition changes.
	 */
	const storeTopRun = topRunOf(projection, activeWindowSize);
	const alignSize = useMemo(
		() =>
			snapWindowToRunBoundary(
				rows,
				activeWindowSize,
				WINDOW_ALIGN_MAX_EXTRA,
				// The COMPLETED-RUN allowance (1b/A): a run whose own opening row is in the
				// store may be snapped all the way to that row, so a settled turn states its
				// true action count and its `Took` clause at open. See the constant's note for
				// why the reach is safe (a collapsed run unmounts what its bar hides) and why
				// the bound is the widen's own.
				WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
				// …and it is for a SETTLED run only: `paneIsLive` is the same liveness the
				// collapse reads, so a turn still being written keeps the ordinary reach and
				// cannot mount its whole streaming prefix (see the snap's own note).
				paneIsLive,
				storeTopRun,
			),
		[rows, activeWindowSize, paneIsLive, storeTopRun],
	);
	/*
	 * The first commit mounts the newest `SWITCH_FIRST_PAINT_ROWS` rows of the
	 * window, plus every row between a saved reading place and the tail so
	 * `restoreReader` finds its anchor. The logical window (`alignSize`, `hidden`)
	 * is unchanged: the rest of it is appended after the first paint and the
	 * settled row set is the same one an unbudgeted mount renders.
	 */
	const restoredAnchorIndex = switchFirstPaintPending
		? restoredRowIndex(rows, restoredScroll)
		: -1;
	const firstPaintRows = switchFirstPaintPending
		? Math.max(
				SWITCH_FIRST_PAINT_ROWS,
				restoredAnchorIndex < 0 ? 0 : rows.length - restoredAnchorIndex,
			)
		: Number.POSITIVE_INFINITY;
	const mountedSize = Math.min(alignSize, firstPaintRows);
	const visible = useMemo(
		() => (total > mountedSize ? rows.slice(total - mountedSize) : rows),
		[rows, total, mountedSize],
	);
	const hidden = Math.max(0, total - alignSize);
	/*
	 * Spend the budget in the first task AFTER the frame that paints the click
	 * commit. A rAF callback alone runs at the START of the rendering update,
	 * before that frame's layout and paint, so the append would land in the
	 * first painted frame and the commit would be paid on the same task the
	 * budget exists to keep light. `afterNextPaint` (rAF, then a posted message)
	 * is the app's own scheduler for this boundary - see `open-trace.ts` - and
	 * is the boundary `painted` is stamped on: the trace's painted frame is the
	 * frame that shows the budgeted rows, and the append commits after it and
	 * paints on the next frame. The clock backstop restores the window when no
	 * frame is rendered at all (an invisible window suspends rAF).
	 */
	useLayoutEffect(() => {
		if (!switchFirstPaintPending) return;
		let cancelled = false;
		let released = false;
		let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
		const clearFallback = () => {
			if (fallbackTimer !== null) {
				clearTimeout(fallbackTimer);
				fallbackTimer = null;
			}
		};
		const release = () => {
			if (cancelled || released) return;
			released = true;
			clearFallback();
			setSwitchFirstPaintSpent(true);
		};
		const post = (callback: () => void) => {
			if (typeof MessageChannel === "function") {
				const channel = new MessageChannel();
				channel.port1.onmessage = () => {
					channel.port1.close();
					callback();
				};
				channel.port2.postMessage(null);
			} else {
				setTimeout(callback, 0);
			}
		};
		if (typeof requestAnimationFrame === "function") {
			afterNextPaint(
				release,
				(callback) => requestAnimationFrame(() => callback()),
				post,
			);
			fallbackTimer = setTimeout(
				release,
				SWITCH_FIRST_PAINT_RELEASE_FALLBACK_MS,
			);
		} else {
			post(release);
		}
		return () => {
			cancelled = true;
			clearFallback();
		};
	}, [switchFirstPaintPending]);
	/*
	 * THE WINDOW'S STRUCTURAL SIGNATURE (UI perf audit P1/P4; PR-6). `rows` is
	 * rebuilt on every streaming flush and `visible` is a fresh slice of it, so a
	 * memo keyed on either re-ran per streamed token - including the tokens that
	 * only append to an answer's text. This is ONE serialization of what the
	 * plan and the feet READ (`collapseRowsKey`, `turn-collapse-model.ts`), and
	 * every memo below that is arithmetic over the window keys on it instead of
	 * on the array.
	 */
	const rowsKey = useMemo(() => collapseRowsKey(visible), [visible]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: rebuilt from `visible` only when the structural `rowsKey` changes; pure assistant prose tokens never change run boundaries or tail ids.
	const newestRunMeta = useMemo(() => {
		const newest = runsOf(visible).at(-1);
		if (!newest) return null;
		const runId = visible[newest.openingIndex]?.record.id ?? null;
		const tailId = visible[newest.endIndex]?.record.id ?? null;
		return runId
			? {
					runId,
					tailId,
					hasAnswer: newest.closingAnswerId !== null,
				}
			: null;
	}, [rowsKey]);
	/*
	 * SYNCHRONOUS SETTLE-LATCH DERIVATION (`A4`).
	 * Updating `watchedState` during render (React's official previous-props
	 * pattern) instead of in a passive post-paint `useEffect` ensures that when
	 * the newest answerless run grows at its tail (or the pane turns live),
	 * `collapseInputs.watchedRunId` already holds `newestRunMeta.runId` on the
	 * very first paint — eliminating the 1-frame collapse-then-uncondense flash.
	 */
	let nextWatchedState = watchedState;
	if (watchedState.session !== conversation) {
		nextWatchedState = {
			session: conversation,
			seen: false,
			tailId: null,
			watchedRun: watchedRunOf(conversation),
		};
	}
	if (newestRunMeta !== null) {
		const firstLook = !nextWatchedState.seen;
		const grew =
			!firstLook &&
			newestRunMeta.tailId !== null &&
			newestRunMeta.tailId !== nextWatchedState.tailId;
		const wrote = grew && !newestRunMeta.hasAnswer;
		const nextRun =
			paneIsLive || wrote ? newestRunMeta.runId : nextWatchedState.watchedRun;
		if (
			!nextWatchedState.seen ||
			nextWatchedState.tailId !== newestRunMeta.tailId ||
			nextWatchedState.watchedRun !== nextRun
		) {
			nextWatchedState = {
				session: conversation,
				seen: true,
				tailId: newestRunMeta.tailId,
				watchedRun: nextRun,
			};
		}
	}
	if (nextWatchedState !== watchedState) {
		setWatchedState(nextWatchedState);
	}
	const watchedRun = nextWatchedState.watchedRun;
	/*
	 * ONE in-flight page for the walk-side consumers — the align fetch below
	 * and the jump walk — while the READER's own scroll path keeps the pager's
	 * raw refusal semantics (`onLoadOlder` straight through).
	 *
	 * HISTORY OF THE SPLIT: the pager used to answer a concurrent ask with
	 * `false`, and a walk read that as "history ends here", so a jump colliding
	 * with an align page fell through to a clamped mount instead of awaiting the
	 * page already on its way. The session hook is now single-flight and SHARES
	 * the in-flight page with every caller (`createOlderLoader`), so this wrapper
	 * is redundant for the hook's own `onLoadOlder`; it is kept because the
	 * walk's callers may be handed any boolean pager (the child reader's), and
	 * sharing is idempotent.
	 */
	const walkLoadOlder = useMemo(
		() => shareInFlight(onLoadOlder),
		[onLoadOlder],
	);
	/*
	 * §E2's aggregation tier, and §E3's foot lines, computed over the SAME visible
	 * rows the list renders. Both are pure (`trace-fold-model.ts`) because both are
	 * arithmetic over the row list that a test can ask about without rendering a
	 * transcript: which runs fold, what a fold says, and what a turn's foot reports.
	 *
	 * Action arithmetic is still the tool ledger alone. Internal receipts -
	 * peer/hub messages, job results, wake deliveries and monitor prompts - may
	 * bridge that ledger in place, with their own family counts and historical
	 * reply/steer indication. Operator asks, prose and arbitrary notices remain
	 * boundaries.
	 */
	/*
	 * Single-tier flat row list: every visible row maps directly to
	 * `{ kind: "row", row }` with no intermediate `<TraceFold>` tier. Expanding a
	 * `<TurnSummary>` bar renders flat `<TranscriptRow>`s directly inside its
	 * left-railed body. Keeps the `isPureAssistantProseDelta` in-place patch so
	 * streaming answer tokens avoid full array rebuilds.
	 */
	const prevRowGroupsRef = useRef<{
		visible: Row[];
		groups: SectionGroup[];
		rowToGroupIndex: Map<string, number>;
	} | null>(null);
	const rowGroups = useMemo<SectionGroup[]>(() => {
		const prev = prevRowGroupsRef.current;
		if (prev !== null && prev.visible.length === visible.length) {
			const changedIndices: number[] = [];
			let canPatch = true;
			for (let i = 0; i < visible.length; i += 1) {
				if (prev.visible[i] === visible[i]) continue;
				if (!isPureAssistantProseDelta(prev.visible[i], visible[i])) {
					canPatch = false;
					break;
				}
				changedIndices.push(i);
			}
			if (canPatch) {
				if (changedIndices.length === 0) return prev.groups;
				const patched = prev.groups.slice();
				let allPatched = true;
				for (const idx of changedIndices) {
					const row = visible[idx];
					const groupIdx = prev.rowToGroupIndex.get(row.record.id);
					if (groupIdx === undefined) {
						allPatched = false;
						break;
					}
					patched[groupIdx] = { kind: "row", row };
				}
				if (allPatched) {
					prevRowGroupsRef.current = {
						...prev,
						visible,
						groups: patched,
					};
					return patched;
				}
			}
		}
		dbgRowGroupsRebuilds.count += 1;
		const rowToGroupIndex = new Map<string, number>();
		const built: SectionGroup[] = visible.map((row, idx) => {
			rowToGroupIndex.set(row.record.id, idx);
			return { kind: "row", row };
		});
		prevRowGroupsRef.current = {
			visible,
			groups: built,
			rowToGroupIndex,
		};
		return built;
	}, [visible]);
	/*
	 * KEYED ON THE WINDOW'S SIGNATURE, NOT ON `visible` (UI perf audit P4; PR-6).
	 * The foot is arithmetic over the same partition the plan builds - counts,
	 * failed ids and worked seconds, all of them structural - so a token that
	 * only lengthens an answer's text cannot change one entry. The foot map's
	 * values are read by ID (`feet.get(row.record.id)`), so the
	 * stale-by-identity map this holds between tokens is the same map.
	 */
	const previousFeet = useRef<ReadonlyMap<string, TurnFoot> | undefined>(
		undefined,
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: rebuilt from `visible` only when the content signature above moves; a `visible` dependency would rebuild it on every streamed token, which is the per-token cost this memo exists to remove.
	const feet = useMemo(() => {
		dbgFeetRebuilds.count += 1;
		/*
		 * The foot counts the SAME unit the caption rule and the collapse model use:
		 * the rows are partitioned by `runsOf`, and the tally resets at a run's
		 * opener. The historical `gap === "turn"` proxy also fires on a steer row,
		 * which used to reset the count mid-turn and let a steered run's foot
		 * disagree with everything above it (F5: a bar saying `12 actions` over a
		 * foot saying `4`).
		 */
		const openerIds = new Set(
			runsOf(visible).map((run) => visible[run.openingIndex].record.id),
		);
		return turnFeet(visible, {
			previous: previousFeet.current,
			/*
			 * `isFailedResult`, not `isError` alone: a `send` that settled `mailbox` or
			 * `unconfirmed` is a non-failure the core leaves `is_error` false for, and the
			 * shared predicate says so here rather than assuming it of the producer. This
			 * one expression feeds the fold's failed count, the turn foot's `· N failed`
			 * AND the failed-row jump's target, so counting a partial result as a failure
			 * would jump the reader to a message sitting in the peer's inbox.
			 */
			failedOf: (row) =>
				row.record.kind === "tool" &&
				isFailedResult(row.record.isError, row.record.delivery),
			/*
			 * The SAME quantity every condensed bar states (`workedSecondsOf`): one
			 * definition, so the bars of a ladder add up to this figure (#708 D1).
			 */
			durationOf: workedSecondsOf,
			isAction: (row) =>
				row.record.kind === "tool" && !isQuietTurnCall(row.record),
			opensRun: (row) => openerIds.has(row.record.id),
		});
	}, [rowsKey]);
	useLayoutEffect(() => {
		previousFeet.current = feet;
	}, [feet]);

	/*
	 * An empty transcript must not claim the column's free space - UNLESS the
	 * reader has not been told what the conversation holds yet.
	 *
	 * This scroller carries `grow` so it absorbs the leftover height between the
	 * header and the composer. With rows in it that is the whole point. With NO
	 * rows it is an empty box that still votes for all the free space, and the
	 * composer band below -- which renders the greeting, the composer and the
	 * suggestion chips on exactly that condition -- is left pinned to the bottom
	 * under a large dark void.
	 *
	 * So the hold asks whether this session is still OWED a page, and NOT `status` -
	 * the handle's composed `awaitingHydration`, the same value the composer band
	 * below reads as `isHydrating`. The distance between those two is the whole of
	 * the pre-merge resolution check's Finding 1. They disagree in both directions
	 * on this path: `Retry` re-arms the stream as `connecting` in front of a
	 * conversation a completed read has already proven EMPTY
	 * (`use-canonical-session.ts` leaves `hydrated` untouched), and a cold session's
	 * `cursor_missing` snapshot goes `live` without hydrating. Keyed on the
	 * transport's word the pane held "Loading conversation…" over a conversation
	 * known to hold nothing while the band took the greeting and its own `grow`, two
	 * contradictory claims splitting one column until the snapshot landed and the
	 * composer dropped to the empty-chat position -- the 468px -> 736px move this
	 * work exists to remove -- and the mirror state (not yet read, already `live`)
	 * left no loading claim anywhere. Both directions are pinned in
	 * `scripts/session-switch.test.mjs`.
	 *
	 * THE THIRD DIRECTION, and it is the operator's own report in a second surface:
	 * a pane with NO session answers "has a page been applied" with `no` forever.
	 * A New chat is a staged draft that opens no stream at all, so keyed on
	 * `hydrated` this pane held `Loading conversation…` and its shimmer rows above
	 * the band's restored greeting and chips - the same two-contradictory-claims
	 * class as Finding 1, and the half the operator would still read as an unfixed
	 * stuck loader. The owed question is composed ONCE, on the canonical session
	 * handle, precisely so a session-less pane cannot be read as a wait that is not
	 * happening; the band and this pane are its two readers.
	 *
	 * THE DECISION IS A MATRIX, NOT A CASE. A row-less pane has exactly one claim
	 * to make, and the rule over all four of its inputs lives in `transcript-pane.ts`,
	 * where a node test walks every combination rather than the directions a defect
	 * happened to be found in. It reads: the pane HOLDS the placeholder exactly
	 * while a page for this session is still owed, there is nothing to scroll, AND
	 * the pane has nothing of its own to say.
	 *
	 * The statement term is there because a pane can be speaking while no page has
	 * been applied: the failure notice (`unavailable` with a published failure, which
	 * the history-read arm publishes with `hydrated` still false by construction) and the
	 * reconnecting line are both CONTENT, and the notice is the only thing on screen
	 * that says what happened and the only place its control lives. This rule once
	 * hid them behind an `overflow: hidden` box 0px tall - measured in the running
	 * app, the scroller box was 880x0 with the notice inside it and the control at
	 * y=60 outside the visible pane - and the reconnecting line was clipped the same
	 * way for the whole retry window (design round 1, D3: scroller h 0, text at
	 * y 70.6). `canonicalTranscriptSpeaks`, in the same module, owns that decision,
	 * and the composer band asks it the same question before it claims the free
	 * height for a greeting.
	 *
	 * Which is also why the placeholder stands down in those two states: beside a
	 * statement it would be a SECOND claim, and the untrue one (the load is not still
	 * running - it failed, or the stream is re-establishing). It adds no geometry
	 * there either, because the scroller is already held out of `collapsed` by the
	 * statement, so the placeholder buys a contradiction and nothing else.
	 *
	 * The three facts stay separate and none implies another: a `reconnecting` or
	 * `unavailable` pane has rows or a statement to show, a `connecting` pane with a
	 * page still owed has no statement of its own, and a pane with rows paints them
	 * whatever its stream is doing. The collapse therefore stands down for all
	 * three, and happens only in the one row where none of them is true.
	 *
	 * `records` rather than `rows` because a record that renders to no row is still
	 * nothing to scroll. (The legacy twin this sentence was written against,
	 * `MessagesView`, has since been deleted with the socket transport, so the
	 * "the two paths change together" it used to bind no longer applies to
	 * anything.)

	 * AND A SEND THIS PANE HAS ADMITTED, which is the case this change exists for
	 * and the one row of the matrix the record list cannot express: the reader has
	 * not been told what the conversation holds, there is nothing to scroll, and
	 * the pane DOES have something of its own to say - the wait line the owner's
	 * admission put in flight. So the placeholder stands down (it would be a
	 * second, weaker claim: the load is not the thing the reader is waiting for
	 * any more) and the pane still does not collapse, because the wait line is
	 * rendered at this scroller's foot and had no height to paint in. Measured
	 * before this term existed: the rung was in the DOM at t+258 ms and its first
	 * painted pixel was at t+13.8 s (QA round 1, Q1) - exactly the dead air the
	 * operator reported on the New-chat path.
	 */
	const paneView = {
		status,
		failure,
		awaitingHydration,
		recordCount: transcript.records.length,
		/*
		 * A send this pane has admitted and the owner has not answered. The pane's
		 * own fact rather than the stream's, and the one row of the matrix that no
		 * record can express: see the term's rationale in `transcript-pane.ts`.
		 */
		admittedSend: starting,
		// The two states a notification click can paint with no authoritative
		// answer in hand. Both are statements of the pane's own, so it must not
		// collapse out of the layout and the band must not offer the greeting over
		// a conversation nobody has read; the rules and the reasoning live in
		// `transcript-pane.ts`, which is the one authority for them.
		missing,
		stale,
		/*
		 * The filter's own hold, as the pane's sixth fact (design round 1, D1):
		 * while the settings answer is owed the rows this flag governs are withheld
		 * from all three paint sites, so the pane's claim has to be "loading" rather
		 * than "nothing" - otherwise the reader is shown an empty conversation for
		 * the length of the hold. See `transcript-pane.ts`.
		 */
		filterHeld: holdFiltering,
		aidaWake: Boolean(aidaWake) && transcript.records.length === 0,
	};
	const holdPlaceholder = transcriptPaneHoldsPlaceholder(paneView);
	useLayoutEffect(() => {
		if (missing || holdPlaceholder || holdFiltering || visible.length === 0) {
			mountedAnchorRef.current = {
				conversation,
				viewEpoch: transcript.viewEpoch,
				startId: null,
				index: 0,
				total: 0,
			};
			return;
		}
		mountedAnchorRef.current = {
			conversation,
			viewEpoch: transcript.viewEpoch,
			startId: visible[0]?.record.id ?? null,
			index: total - visible.length,
			total,
		};
	}, [
		conversation,
		holdFiltering,
		holdPlaceholder,
		missing,
		total,
		transcript.viewEpoch,
		visible,
	]);
	// Only a committed, paintable view can lend its layout to a durable receipt.
	// An abandoned render, a different route or a history reset cannot claim it.
	useLayoutEffect(() => {
		committedAsks.current =
			askSession &&
			!missing &&
			!holdPlaceholder &&
			!holdFiltering &&
			askLayout.queueCards.size
				? {
						route: askRoute,
						session: askSession,
						epoch: transcript.viewEpoch,
						cards: askLayout.queueCards,
					}
				: null;
	}, [
		askLayout.queueCards,
		askRoute,
		askSession,
		holdFiltering,
		holdPlaceholder,
		missing,
		transcript.viewEpoch,
	]);
	const collapsed = transcriptPaneCollapses(paneView);

	/*
	 * The END of the click-to-visible trace: the first commit that paints a
	 * transcript row for this conversation.
	 *
	 * A LAYOUT effect rather than a passive one on purpose. A passive effect runs
	 * after the browser could have painted, so it would measure when React
	 * happened to schedule the callback rather than when the user could read a
	 * row. Once per conversation: a mark per row would measure scrolling rather
	 * than the click, and the point of the trace is the FIRST row. The sibling
	 * mark is at the click (`app.tsx`), and `performance.measure` throws when
	 * either mark is absent - the ordinary case for a conversation opened from
	 * the sidebar - so it is guarded rather than caught.
	 *
	 * The requested mark is CONSUMED, and a stale one is refused (review round 1,
	 * R1-5). It is written by the click and never expired, so measuring from it
	 * whenever it exists means the next conversation opened from the sidebar
	 * produces a measure running from the ORIGINAL click - phantom multi-second
	 * samples in exactly the p50/p95 this trace is collected for. Clearing after
	 * the measure keeps one click to one sample; the age gate covers a click
	 * whose window never paints a row, which would otherwise poison the first
	 * sample after the app returns to it.
	 */
	const tracedSession = useRef<string | null>(null);
	// The open trace's `routed` stage: the pane committed for this session.
	// A no-op unless a trace for exactly this id is open.
	useLayoutEffect(() => {
		openTrace.note(sessionId, "routed");
	}, [sessionId]);
	useLayoutEffect(() => {
		if (visible.length === 0) return;
		const key = sessionId ?? "";
		if (tracedSession.current === key) return;
		tracedSession.current = key;
		performance.mark("lop:open:first-row");
		// The logged open trace's `content` stage; it schedules its own
		// next-frame `painted` proxy (see `open-trace.ts`).
		openTrace.note(sessionId, "content");
		const requested = performance
			.getEntriesByName("lop:open:requested", "mark")
			.at(-1);
		if (requested && performance.now() - requested.startTime <= OPEN_TRACE_MS) {
			performance.measure(
				"lop:open:to-first-row",
				"lop:open:requested",
				"lop:open:first-row",
			);
		}
		performance.clearMarks("lop:open:requested");
		performance.clearMarks("lop:open:first-row");
		performance.clearMeasures("lop:open:to-first-row");
	}, [visible.length, sessionId]);

	/*
	 * THE PAINT FIELDS of the open trace (`paint=`, see `open-trace.ts`): what this
	 * mount's FIRST committed rows were, and whether they filled the pane.
	 *
	 * WHY THIS IS KEYED ON THE TRACE'S TARGET AND NOT ON `sessionId`: the rows a
	 * seeded paint shows exist while `frontend` is still null, which is exactly
	 * the window `routed` and `content` above are blind to - they pass
	 * `frontend?.session_id`, so a cached paint left no mark at all. The trace's
	 * own target is the id the click named AND the id the paint cache is addressed
	 * by (`paintSeed` is `readPaint`), so the two agree by construction.
	 *
	 * WHY THE CACHE IS READ AT THE PANE'S OWN COMMIT rather than handed down: the
	 * pane is the only surface that knows when its rows first COMMITTED, and the
	 * entry it reads was written when that conversation was last left.
	 *
	 * THE OLD PANE'S WRITE DOES NOT PRECEDE THIS READ (agent review round 1, R1-4).
	 * `writePaint` runs from a `useEffect` cleanup ("Cache this conversation's paint
	 * on the way out", `use-canonical-session.ts`), and in React 18 a deleted
	 * subtree's passive cleanups run AFTER the new tree's layout effects - so the
	 * pane being left writes after this reads. The claim that survives, and is the
	 * one this needs, is narrower: the TARGET's own entry was written when that
	 * conversation was last left, and no other writer of that key runs between that
	 * write and this read.
	 *
	 * ONE `Map` read is the cost, and it makes the claim checkable against the thing
	 * it describes: an entry present is a seed, an absent one is no seed.
	 *
	 * WHAT IS MEASURED, AND THE ONCE-PER-MOUNT RULE, LIVE IN `tracePanePaint`
	 * (`open-trace.ts`): they decide what a pane may say, and a source regex cannot
	 * tell a pane that mounted BEFORE the click from one that mounted FOR it (agent
	 * review round 1, R1-1/R1-2). In particular `fills` is the content column's own
	 * box against the scroller's inner box - `open-trace.ts` carries why
	 * `scrollHeight` cannot be the test there.
	 */
	const paintTrace = useRef<PanePaintTrace | null>(null);
	// React keeps the first initialiser's value; the null check keeps the latch from
	// being rebuilt on every streaming render.
	if (paintTrace.current === null) paintTrace.current = createPanePaintTrace();
	useLayoutEffect(() => {
		const trace = paintTrace.current;
		if (trace === null) return;
		tracePanePaint(trace, {
			activeSessionId: () => openTrace.activeSessionId(),
			currentToken: () => openTrace.currentToken(),
			notePaint: (target, token, stamp) =>
				openTrace.notePaint(target, token, stamp),
			readPaint,
			missReason: paintMissReason,
			visibleRows: visible.length,
			/*
			 * MEASURED ON THE NEXT FRAME, NOT IN THIS EFFECT (architect job
			 * 2c7355d0a83d): this layout effect runs inside the click's own task, and
			 * `boxes()` reads `getComputedStyle` + `getBoundingClientRect` on the DOM
			 * the commit just wrote, forcing a synchronous style recalc and layout of
			 * the whole fresh pane before the browser could paint it. A rAF callback
			 * runs at the start of the next frame, whose own layout it then pays for.
			 */
			afterFrame: (measure) => {
				if (typeof requestAnimationFrame === "function")
					requestAnimationFrame(() => measure());
				else measure();
			},
			boxes: () => {
				const content = contentRef.current;
				const scroller = containerRef.current;
				if (!content || !scroller) return null;
				let paddingTop = 0;
				let paddingBottom = 0;
				if (typeof getComputedStyle === "function") {
					const style = getComputedStyle(scroller);
					paddingTop = Number.parseFloat(style.paddingTop);
					paddingBottom = Number.parseFloat(style.paddingBottom);
				}
				return {
					contentHeight: content.getBoundingClientRect().height,
					scrollerClientHeight: scroller.clientHeight,
					paddingTop,
					paddingBottom,
				};
			},
		});
	}, [containerRef, visible.length]);

	// Both growth paths now go through one policy. The local window used to
	// widen from its own raw `scroll` listener, once per EVENT below 320px from
	// the top, which meant a single fling widened it by dozens of steps and
	// mounted hundreds of rows for one gesture. It is the same jitter family as
	// the missing durable paging and it gets the same discipline.
	//
	// THE STEP IS CHOSEN IN THE READER'S CURRENCY (loader-continuity 1b). A raw
	// `+WINDOW_STEP` over a transcript of finished turns moves the count in the
	// slot and mounts rows the collapse hides again, so the reader's gesture
	// reveals nothing: measured on the operator's journal, one 618-row run
	// painted 4-7 rows across window 60..300, and the bar only gained its real
	// count and its `Took` clause at window 300. `widenTarget` walks the same
	// steps until the window PAINTS `minVisibleRows` more rows than the one it
	// started from, and stops at `WIDEN_MAX_STEPS` steps - the bound the reveal
	// chain already uses, so one gesture still reveals one window's worth.
	const widen = useCallback(() => {
		setWindowSize(() =>
			Math.min(
				total,
				widenTarget(rowsRef.current, widenInputs.current.mounted, {
					step: WINDOW_STEP,
					live: widenInputs.current.live,
					openRuns: widenInputs.current.openRuns,
					inlineBoundaryAfter: widenInputs.current.inlineBoundaryAfter,
					/*
					 * The reader's OWN mode (M1/Q1): a `by-response` transcript keeps rows the
					 * `by-turn` plan calls hidden, so a step measured without it stops late and
					 * commits a larger window than one gesture promises. See `widenInputs`.
					 */
					mode: widenInputs.current.mode,
					/* The latch, same reason as the mode: one measurement, one plan (see the ref). */
					watchedRunId: widenInputs.current.watchedRunId,
					hasMore: widenInputs.current.hasMore,
					snapMaxExtra: WINDOW_ALIGN_MAX_EXTRA,
					// The render's OWN second bound (the completed-run allowance), so the
					// step's painted delta is measured against the window the component
					// actually mounts - agent review round 1, R1-1.
					completedRunMaxExtra: WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
					maxRows: Math.min(
						total,
						widenInputs.current.mounted + WIDEN_MAX_STEPS * WINDOW_STEP,
					),
				}),
			),
		);
	}, [total]);

	/*
	 * THE PAINT COUNT THE PAGING HOOK SETTLES IN (design §5.2).
	 *
	 * The hook judges whether a reveal showed the reader anything, and the only
	 * honest currency for that is the rows the collapse actually PAINTS — the same
	 * count `widenTarget` above searches with, read through the same function so
	 * there is one measurement and not a second counting path. It is read through
	 * `widenInputs` for the reason that ref exists: the reveal is dispatched from
	 * an input event long after the render that computed these, and a settle
	 * arrives after the commit that changed them, so the accessor has to read
	 * whatever is CURRENT at the moment it is called rather than close over a
	 * render's values. `rowsRef.current` is the whole list (the window is a slice
	 * of it) and `mounted` is `alignSize`, the size the reader is looking at — the
	 * pair `widen` measures against above.
	 *
	 * No dependency list entries: every input is read through a ref at call time,
	 * and a fresh identity per render would only re-create the hook's `live` ref.
	 */
	const readPaintedRows = useCallback(
		() =>
			paintedRows(rowsRef.current, widenInputs.current.mounted, {
				step: WINDOW_STEP,
				live: widenInputs.current.live,
				openRuns: widenInputs.current.openRuns,
				inlineBoundaryAfter: widenInputs.current.inlineBoundaryAfter,
				mode: widenInputs.current.mode,
				watchedRunId: widenInputs.current.watchedRunId,
				hasMore: widenInputs.current.hasMore,
				snapMaxExtra: WINDOW_ALIGN_MAX_EXTRA,
				completedRunMaxExtra: WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
			}),
		[],
	);

	const showOlderHistory =
		transcript.records.length > 0 && !stale && !missing && !holdFiltering;
	const showOlderHistoryReserve =
		transcript.records.length > 0 && stale && !missing && !holdFiltering;
	// A fresh page or local render window can still be only the tail. Read
	// coverage, not the slot's transient loading/failure state or action visibility.
	// Without a cache claim, a visible, unproven history cannot claim the start
	// either. Leave the placeholder and the cache's own coverage rule alone.
	const partialHistory =
		!holdPlaceholder &&
		(transcript.hasMore ||
			hidden > 0 ||
			(showOlderHistory && !hydrationProven && paintComplete === null));
	// A new team's first page can be only hidden setup context. A cursor still
	// needs its pager, but it doesn't turn the prompt we just painted into a
	// partial tail. Remember the committed opener across owner adoption (which
	// clears openingSendId), only while it's still this pane's first visible row.
	const openingAnchor = useRef<{ session: string; id: string } | null>(null);
	const firstRow = visible[0]?.record;
	const openerId =
		pagingNewSession &&
		hidden === 0 &&
		firstRow?.kind === "user" &&
		(firstRow.id === transcript.openingSendId ||
			(openingAnchor.current?.session === foldKey &&
				openingAnchor.current.id === firstRow.id))
			? firstRow.id
			: null;
	useLayoutEffect(() => {
		openingAnchor.current = openerId
			? { session: foldKey, id: openerId }
			: null;
	}, [foldKey, openerId]);
	const topAnchor =
		paintKeepsTopAnchor(paintComplete) &&
		(!partialHistory ||
			(openerId !== null && restoredScroll?.pinned !== false));
	const transportDown = olderTransportDown ?? status !== "live";
	// A stream can drop its frontend on reconnect or lag a tab switch. Scope the
	// pager to the selected pane, and let only its own authoritative rows start
	// the opening fill. A restored reading position wins over that fill.
	const pagingSessionKey =
		pagingSessionId === undefined ? conversation : pagingSessionId;
	const pageMatchesSelection =
		pagingSessionId === undefined ||
		(pagingSessionId !== null && sessionId === pagingSessionId);
	const hasOlderHistory = Boolean(transcript.hasMore) || hidden > 0;
	const openingPresentation =
		restoredScroll?.pinned === false || (pagingNewSession && !hasOlderHistory)
			? "skip"
			: pageMatchesSelection &&
					showOlderHistory &&
					!transportDown &&
					!awaitingHydration &&
					!holdPlaceholder
				? "ready"
				: "pending";
	const {
		slotState,
		showConversationStart,
		compactStartSlot,
		requestOlder,
		mayAutoWalk,
		followingTail,
		syncTailLayout,
		disclosurePin,
		acknowledgeOwnWrite,
		layout: scrollLayout,
	} = useScrollPaging({
		containerRef,
		onJumpToLatest,
		startPinned: restoredScroll?.pinned !== false,
		// A traced switch mount defers its first forced geometry to the next
		// frame (still before that frame paints); every other mount is unchanged.
		deferMountLayout: switchMount.current === true,
		startSlotRef,
		cachedStartReserve: showOlderHistoryReserve,
		startMarkerEnabled:
			showOlderHistory && pageMatchesSelection && !starting && !holdPlaceholder,
		sessionKey: pagingSessionKey,
		viewEpoch: transcript.viewEpoch,
		openingPresentation,
		hiddenRows: hidden,
		hasMore: Boolean(transcript.hasMore),
		/*
		 * The end claim's proof, from the one place that holds it — see the prop's
		 * docblock. The default true belongs to callers with no owed page; this
		 * call site passes the value itself.
		 */
		hydrationProven,
		historyReadPending,
		onWiden: widen,
		paintedRows: readPaintedRows,
		onLoadOlder,
		onLoadOlderOutcome,
		olderFailed,
		loadingOlder,
		// The content node exists only once the transcript is non-empty; this is
		// what re-runs the observer effect at that moment.
		contentKey: collapsed ? "empty" : "filled",
		// The MOUNTED count, not the total: a local widen reveals rows the
		// transcript already had, so `rows.length` does not change and the
		// pre-paint correction would skip exactly the reveal that displaces the
		// reader furthest. `visible.length` changes on both growth paths.
		rowCount: visible.length,
		// The synthetic send floor is padding, not rows: the start slot's tall
		// test reads it so the first overflow it creates cannot drop the view.
		sendFloor: sendFloorPrefix,
	});
	/*
	 * THE READER COMES BACK WHERE THEY LEFT (operator report, 2026-11-12: "when i
	 * switch between team bridge and session ... it has some sort of loading
	 * mechanism to load conversation"; QA measured the other half - 0 of 12
	 * scrolled returns kept their place, because the panel unmounts on the route
	 * change and this scroller's only resting place is the tail).
	 *
	 * A LAYOUT effect so the FIRST painted frame of the return is already the
	 * reader's place rather than a bottom-anchored frame that the next one
	 * corrects. The write is acknowledged to the paging hook for the reason the
	 * pressed-bar correction's is: this scroller's listeners would otherwise read
	 * it as the reader travelling older-ward and arm a page demand from it.
	 *
	 * The initial model window already includes the saved row and the DOM
	 * window leases its slot for this commit. If the row is folded away or
	 * the page no longer holds it, keep the tail; never guess a neighbour.
	 */
	const restorePending = useRef<PaintedScroll | null>(restoredScroll);
	const restoreClampId =
		restorePending.current?.pinned === false &&
		restorePending.current.userTurnClamped
			? restorePending.current.id
			: null;
	// A remembered-open reply isn't a press. Sample at the owned splice,
	// not dispatch or mount: the reader may have scrolled while waiting.
	const beforeAutoCommit = useCallback(() => {
		const region = containerRef.current;
		if (region) restorePending.current = measuredScroll(region, true);
	}, [containerRef]);
	const restoreReader = () => {
		const anchor = restorePending.current;
		if (!anchor || anchor.pinned) return;
		const region = containerRef.current;
		if (!region) return;
		const row = [
			...region.querySelectorAll<HTMLElement>("[data-record-id]"),
		].find(
			(element) =>
				element.dataset.recordId === anchor.id ||
				element.dataset.askRequestId === anchor.id,
		);
		restorePending.current = null;
		if (!row) {
			// Saved anchor is no longer in the DOM (folded or evicted): fall back to
			// the live tail and re-pin rather than leaving the normal scroller at 0.
			const range = Math.max(0, region.scrollHeight - region.clientHeight);
			if (Math.abs(range - region.scrollTop) >= 0.5) {
				const before = region.scrollTop;
				region.scrollTop = range;
				acknowledgeOwnWrite(before, region.scrollTop);
			}
			pinScrollerToTail(region);
			return;
		}
		// The write is ours, so its scroll event cannot seed the reader's
		// standing hold. Rebase it here, before any measured spacers replace
		// estimates or a fresh page replaces the cached records.
		const release = scrollLayout.retainNavigation();
		try {
			const before = region.scrollTop;
			scrollRegionToTop(region, row, "normal", anchor.offsetPx);
			acknowledgeOwnWrite(before, region.scrollTop);
		} finally {
			release();
		}
	};
	/*
	 * REMEMBER THE READER'S PLACE ON THE WAY OUT.
	 *
	 * A LAYOUT cleanup, for two measured reasons: it is the last moment this
	 * scroller is still in the document (React removes the deleted node after its
	 * layout destroys run), and it runs BEFORE the session hook's passive cleanup
	 * writes the paint - `writePaintScroll` hands it the place, and `writePaint`
	 * carries the value forward for exactly that ordering (including a session's
	 * first leave, where no paint entry exists yet).
	 */
	useLayoutEffect(() => {
		if (!conversationId) return;
		return () => {
			const region = containerRef.current;
			/*
			 * A SKIPPED MEASUREMENT RECORDS THE TAIL (agent review C4). Returning
			 * here left whatever the PREVIOUS visit wrote standing, so a cleanup that
			 * could not measure (a detached node, a zero-height pane) restored a place
			 * from two visits ago. The reader is at no measured place, and the tail is
			 * the honest one; recording it also tells `writePaint` that this visit's
			 * answer is known rather than absent.
			 */
			const place =
				region?.isConnected && region.clientHeight > 0
					? measuredScroll(region)
					: PINNED_SCROLL;
			const sentPrompt = arrivalLedger.current?.sentPrompt;
			writePaintScroll(
				conversationId,
				sentPrompt ? { ...place, sentPrompt } : place,
			);
		};
	}, [conversationId, containerRef]);
	const remeasureTodoHost = useCallback(
		(source: HTMLElement | null, destination: HTMLElement | null) => {
			for (const node of [source, destination]) {
				const slot = node?.closest<HTMLElement>("[data-lo-entry-key]");
				if (slot) mountAdapter.current?.remeasure(slot);
			}
		},
		[],
	);
	const rememberTodoPress = useCallback(
		(button: HTMLButtonElement, priorTop?: number) => {
			// Read the old state before commit. A live-to-settled handoff is not a press.
			if (
				priorTop === undefined &&
				button.getAttribute("aria-expanded") !== "true"
			)
				disclosurePin(button, true);
			pressedTodo.current = {
				button,
				top: priorTop ?? button.getBoundingClientRect().top,
				handoff: priorTop !== undefined,
			};
		},
		[disclosurePin],
	);
	const openBar = useCallback(
		(
			runKey: string,
			firstId: string,
			open: boolean,
			collapsedSpans?: readonly CollapsedSpanRef[] | null,
		) => {
			/*
			 * RECORDED FOR A CLOSE AS WELL AS AN OPEN (QA round 2, QA-2). The open
			 * was compensated first because that is where the defect was measured;
			 * the close moves the viewport the other way by the same span and is
			 * just as much the reader's press, so it takes the same record and the
			 * same single write. One record per press, consumed by the next commit,
			 * so the two movements cannot double-count each other - the open's write
			 * is already spent, and acknowledged, before the close is pressed.
			 */
			const bar = barFor(firstId);
			if (bar) {
				if (open) disclosurePin(firstId, true);
				pressedBar.current = {
					id: firstId,
					closing: !open,
					top: bar.getBoundingClientRect().top,
				};
			}
			setRunOpen(runKey, open);
			if (open && collapsedSpans && collapsedSpans.length > 0) {
				for (const span of collapsedSpans) {
					if (span.continuationAfterId !== undefined) continue;
					requestSpanExpand(
						firstId,
						span.spanStartId,
						span.spanEndId,
						undefined,
						"open",
					);
				}
			}
		},
		[barFor, disclosurePin, requestSpanExpand, setRunOpen],
	);
	/*
	 * A PRESSED BAR STAYS WHERE IT WAS PRESSED (UX review round 1 on #708, U1).
	 *
	 * The disclosure idiom is "the row you press stays and its content appears
	 * under it". The browser's scroll anchoring gives that everywhere except at
	 * the bottom of this transcript: a reader there is pinned to the tail, so the
	 * tail follow carries them down by whatever opens and the pressed bar is
	 * pushed off the top (measured on the then-reversed scroller: y 272 to -348,
	 * with 620px of opened span between the reader and the bar's label).
	 * A reader following live work sits at the bottom, so that is the most likely
	 * place for the press.
	 *
	 * So the press records where the bar is, and the commit that MOUNTS OR
	 * UNMOUNTS its content moves the scroller by exactly how far the bar moved -
	 * the close needs this as much as the open (QA round 2, QA-2: an un-
	 * compensated close moved the reader about 2.5 span-lengths, the same defect
	 * with the sign flipped). Where the
	 * browser already held the bar (top, mid-transcript) the delta is zero and
	 * this writes nothing, so it cannot fight the anchoring it complements. The
	 * shift has the motion's own sign on the top-down axis (a bar that moved up
	 * the viewport is brought back by a lower `scrollTop`), and it is one
	 * assignment in the layout phase, so no frame paints the bar off-screen first.
	 *
	 * Opening releases the pin before the expansion can carry a follower past
	 * the bar. A matching close can restore it only after layout, including the
	 * common case where the bar held still and no scroll event will arrive.
	 *
	 * THE WRITE IS ACKNOWLEDGED TO THE PAGING HOOK, and that is not bookkeeping
	 * (review round 2, MINOR-3). This scroller's `onPointerDown` opened the hook's
	 * drag window when the reader pressed the bar, so the `scroll` event this
	 * write produces would otherwise be read as the reader dragging older-ward:
	 * a correction recorded as input, which arms a paging demand from a click.
	 * `acknowledgeOwnWrite` takes the offsets around the assignment, so a write
	 * the browser clamps to nothing claims nothing either.
	 */
	useLayoutEffect(() => {
		const pressed = pressedTodo.current ?? pressedBar.current;
		if (pressed === null) return;
		pressedBar.current = null;
		pressedTodo.current = null;
		const region = containerRef.current;
		const bar = "button" in pressed ? pressed.button : barFor(pressed.id);
		if (!region || !bar?.isConnected) return;
		const handoff = "handoff" in pressed && pressed.handoff;
		if (handoff && scrollLayout.following()) return;
		const control = bar.matches("[aria-expanded]")
			? bar
			: bar.querySelector("[aria-expanded]");
		const closing = control?.getAttribute("aria-expanded") === "false";
		if (!handoff && !closing && scrollLayout.following())
			releaseTailPin(region);
		const moved = bar.getBoundingClientRect().top - pressed.top;
		if (Math.abs(moved) >= 1) {
			// A handoff can split the old top record from the visible disclosure.
			// Rebase that hold after correcting the residual or it can undo us.
			const release = handoff ? scrollLayout.retainNavigation() : null;
			try {
				const before = region.scrollTop;
				region.scrollTop += moved;
				acknowledgeOwnWrite(before, region.scrollTop);
			} finally {
				release?.();
			}
		}
		if (handoff || !closing) return;
		if ("button" in pressed) disclosurePin(pressed.button, false);
		else if (pressed.closing)
			disclosurePin(
				pressed.id,
				false,
				bar.querySelector('[data-disclosure-body][aria-hidden="true"]'),
			);
	});
	/*
	 * §D7's near path, wired to the rail's ticks: ensure the row is reachable
	 * (load pages, mount the render window), reveal it through the collapse
	 * walk, centre it in the scroller, flash it.
	 *
	 * The window mount is this layer's job because the window is this layer's
	 * state: the model can hold a row the window has not mounted (`slice(total
	 * - windowSize)` mounts from the tail), so the loop's `mount` widens it
	 * exactly as far as the row and no further — the same write the reader's
	 * own scroll makes, one commit wide.
	 */
	const jumpTo = useCallback(
		async (target: string | readonly string[], missCopy: string) => {
			const region = containerRef.current;
			const root =
				region?.querySelector<HTMLElement>("[data-lo-transcript-content]") ??
				null;
			if (!region || !root) return;
			const candidates = Array.isArray(target) ? target : [target];
			if (candidates.length === 0) return;
			const generation = foldSession.current;
			const epoch = transcriptEpoch.current;
			const releases = candidates.map((candidate) =>
				mountAdapter.current?.acquire(candidate),
			);
			try {
				const findTargetRow = () => {
					for (const candidate of candidates) {
						const match = rowsRef.current.find(
							(row) =>
								row.record.id === candidate ||
								row.record.sourceEntryId === candidate,
						);
						if (match) return match;
					}
					return undefined;
				};
				const resolveTargetId = (): string =>
					findTargetRow()?.record.id ?? candidates[0];
				const hasTargetLoaded = (): boolean => findTargetRow() !== undefined;
				// Auto-expand an unhydrated `collapsed_segment` when Find or a jump
				// targets an id or journal_seq that falls inside its collapsed span.
				const expandCoveringCollapsedSpan = async (): Promise<
					"expanded" | "error" | "none"
				> => {
					if (!onExpandSpan) return "none";
					const state = transcriptRef.current;
					const targetSeqs = candidates
						.map((candidate) => state.journalPositions?.get(candidate)?.seq)
						.filter((seq): seq is number => typeof seq === "number");
					const covering = state.records.find(
						(
							record,
						): record is Extract<
							TranscriptRecord,
							{ kind: "collapsed_segment" }
						> => {
							if (record.kind !== "collapsed_segment") return false;
							if (
								candidates.some(
									(candidate) =>
										record.firstId === candidate ||
										record.spanStartId === candidate ||
										record.spanEndId === candidate,
								)
							) {
								return true;
							}
							return (
								record.firstSeq !== undefined &&
								record.lastSeq !== undefined &&
								targetSeqs.some(
									(targetSeq) =>
										targetSeq >= (record.firstSeq as number) &&
										targetSeq <= (record.lastSeq as number),
								)
							);
						},
					);
					if (!covering) return "none";
					const owningKey =
						collapseRef.current?.runs
							.flatMap((run) => run.segments)
							.find((seg) => seg.segmentIds.includes(covering.id))?.key ??
						covering.segmentKey;
					spanAutoRequestedRef.current.add(covering.spanStartId);
					setRunOpen(owningKey, true);
					let afterId = covering.continuationAfterId;
					for (let chunk = 0; chunk < 20; chunk += 1) {
						if (
							foldSession.current !== generation ||
							transcriptEpoch.current !== epoch
						) {
							return "none";
						}
						let failed = false;
						const page = await onExpandSpan(
							covering.spanStartId,
							covering.spanEndId,
							afterId,
						).catch(() => {
							failed = true;
							return null;
						});
						if (failed) {
							if (
								foldSession.current === generation &&
								transcriptEpoch.current === epoch
							) {
								setSpanStatus((current) =>
									current[covering.spanStartId] === "error"
										? current
										: { ...current, [covering.spanStartId]: "error" },
								);
							}
							return "error";
						}
						await new Promise<void>((resolve) =>
							requestAnimationFrame(() => resolve()),
						);
						if (
							hasTargetLoaded() ||
							!page?.has_more_in_span ||
							!page.next_after_id
						) {
							break;
						}
						afterId = page.next_after_id;
					}
					return "expanded";
				};
				let expandOutcome: "expanded" | "error" | "none" = "none";
				if (!hasTargetLoaded()) {
					expandOutcome = await expandCoveringCollapsedSpan();
				}
				if (expandOutcome === "error") return;
				// Condensed jump fallback (`around_id` + `condensed=1`): when Find/Jump
				// targets an interior row buried inside an unhydrated span (whose id
				// and journal_seq are not yet resident client-side) or an off-page row,
				// ask Core for the pre-expanded window around the target id.
				if (
					!hasTargetLoaded() &&
					onLoadAround &&
					(transcriptRef.current.records.some(
						(record) => record.kind === "collapsed_segment",
					) ||
						transcriptRef.current.hasMore)
				) {
					let loadedAround = false;
					for (const candidate of candidates) {
						loadedAround = await onLoadAround(candidate).catch(() => false);
						if (
							foldSession.current !== generation ||
							transcriptEpoch.current !== epoch
						) {
							return;
						}
						if (loadedAround) break;
					}
					if (loadedAround) {
						await new Promise<void>((resolve) =>
							requestAnimationFrame(() => resolve()),
						);
						if (!hasTargetLoaded()) {
							await expandCoveringCollapsedSpan();
						}
					}
				}
				// Only the opt-in adapter schedules a DOM lease commit. The intrinsic
				// path must retain its synchronous history/refusal behavior.
				if (mountAdapter.current?.requested)
					await new Promise<void>((resolve) =>
						requestAnimationFrame(() => resolve()),
					);
				const reachable = await ensureReachable({
					isReachable: () =>
						foldSession.current !== generation ||
						transcriptEpoch.current !== epoch ||
						isRecordReachable(root, resolveTargetId()),
					rowDistance: () => {
						const targetId = resolveTargetId();
						const index = rowsRef.current.findIndex(
							(row) => row.record.id === targetId,
						);
						return index === -1 ? null : rowsRef.current.length - index;
					},
					mount: (distance) => {
						/*
						 * The row's EXACT distance - no margin. The old +16 rows were the
						 * centring era's headroom (Q-2: a page-leading target had nothing
						 * above it to centre against and clamped, -254 px), and the jump
						 * now anchors the row's TOP at the scrollport's top (issue #680),
						 * where the margin buys nothing: for the oldest mounted row the
						 * oldest-end clamp IS the anchor, and the landing's settle
						 * re-measures after this write commits. A viewport-derived margin
						 * comes back only if the rendered matrix shows a case that needs it
						 * (the frames decide, never a fixed row guess).
						 */
						setWindowSize((current) =>
							current >= distance ? current : distance,
						);
					},
					loadOlder: async () => {
						const applied = await walkLoadOlder();
						if (applied) await expandCoveringCollapsedSpan();
						return applied;
					},
				});
				if (
					foldSession.current !== generation ||
					transcriptEpoch.current !== epoch
				)
					return;
				if (!reachable) {
					showInfoToast(missCopy);
					return;
				}
				const outcome = await jumpToEntry(
					root,
					region,
					resolveTargetId(),
					() =>
						foldSession.current === generation &&
						transcriptEpoch.current === epoch,
				);
				if (
					foldSession.current !== generation ||
					transcriptEpoch.current !== epoch
				)
					return;
				if (outcome === "missing") showInfoToast(missCopy);
			} finally {
				// Retain the target through reveal, expansion, landing and a range
				// read at the destination; DOM omission is never a history miss.
				await new Promise<void>((resolve) =>
					requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
				);
				for (const release of releases) release?.();
			}
		},
		[containerRef, onExpandSpan, onLoadAround, setRunOpen, walkLoadOlder],
	);
	/*
	 * The rail's ticks and the search overlay both land through this near path
	 * (`ensureReachable` above); the two callers differ only in the sentence a
	 * refusal speaks, so that is the argument rather than a second loop.
	 */
	const jumpToCheckpoint = useCallback(
		(id: string) => void jumpTo(id, checkpointJumpMissCopy()),
		[jumpTo],
	);
	const jumpToSearchHit = useCallback(
		(id: string) => jumpTo(id, THREAD_SEARCH_JUMP_MISS_COPY),
		[jumpTo],
	);
	/*
	 * The notifications drawer's "Show in conversation": the same near path, for
	 * the `notify` call's row (`tool:<call id>`), so a flag line inside a collapsed
	 * turn or in history not yet loaded is reached instead of silently missed.
	 */
	const notificationReveal = useNotificationReveal((state) => state.request);
	const settleNotificationReveal = useNotificationReveal(
		(state) => state.settle,
	);
	useEffect(() => {
		if (!notificationReveal || sessionId === null) return;
		if (notificationReveal.sessionId !== sessionId) return;
		settleNotificationReveal(notificationReveal.nonce);
		const { anchorId } = notificationReveal;
		// Prefer the `notify` tool row (`tool:<call id>`), falling back to the raw
		// message entry id for assistant-anchored items (e.g. historical `completion:*`).
		const toolTargetId = `tool:${anchorId}`; // i18n: ignore canonical transcript tool record id, never rendered
		const targets = anchorId.startsWith("tool:")
			? anchorId
			: ([toolTargetId, anchorId] as const);
		void jumpTo(targets, THREAD_SEARCH_JUMP_MISS_COPY);
	}, [notificationReveal, sessionId, jumpTo, settleNotificationReveal]);
	/*
	 * The voice History's "Full reply in chat": the same near path, for the message
	 * the row spoke from. Only this conversation's own request is honoured.
	 */
	const voiceReveal = useVoiceStore((state) => state.reveal);
	const settleVoiceReveal = useVoiceStore((state) => state.settleReveal);
	useEffect(() => {
		if (!voiceReveal || sessionId === null) return;
		if (voiceReveal.sessionId !== sessionId) return;
		settleVoiceReveal(voiceReveal.nonce);
		void jumpTo(voiceReveal.messageId, THREAD_SEARCH_JUMP_MISS_COPY);
	}, [voiceReveal, sessionId, jumpTo, settleVoiceReveal]);

	// Measurement hook: one mark per commit of this list. Read with
	// performance.getEntriesByName("lop:transcript:render").
	const commits = useRef(0);
	const [perf, setPerf] = useState("");

	/*
	 * The reader's transcript display mode (issue #756): read as the RAW stored
	 * value and parsed at the one call site that consumes it (`collapsePlan`
	 * below), so a tampered or future token is judged where it is used rather
	 * than trusted on the way in.
	 */
	const transcriptDisplayMode = useUiPreferencesStore(
		(state) => state.transcriptDisplayMode,
	);
	const [perfHudEnabled] = useState(() => {
		if (!import.meta.env?.DEV) return false;
		try {
			return window.localStorage.getItem("lopPerfHud") === "on";
		} catch {
			return false;
		}
	});
	// Emit render marks only outside production builds (preserving dev tooling
	// and node desktop tests where `import.meta.env` is `{}`), or when the perf
	// HUD is explicitly enabled.
	const emitRenderMarks = import.meta.env?.PROD !== true || perfHudEnabled;
	useLayoutEffect(() => {
		commits.current += 1;
		if (!emitRenderMarks) return;
		// Keep one per-commit mark for load-sequence diagnostics (`session-load-sequence`),
		// capped at 200 entries with zero `getEntriesByName()` calls per commit so
		// `PerformanceTimeline` never grows unboundedly in long sessions.
		if (commits.current > 200 && commits.current % 200 === 0) {
			performance.clearMarks("lop:transcript:render");
		}
		performance.mark("lop:transcript:render", {
			detail: { rows: visible.length, commit: commits.current },
		});
	});
	// Opt-in DEV perf HUD readout (`localStorage.lopPerfHud === "on"`). Avoids
	// unbounded PerformanceTimeline growth and 1 Hz sorting/setState churn by default.
	useEffect(() => {
		if (!perfHudEnabled) return;
		const timer = window.setInterval(() => {
			const flushes = performance
				.getEntriesByName("lop:transcript:flush")
				.map((entry) => entry.duration)
				.sort((a, b) => a - b);
			const p50 = flushes[Math.floor(flushes.length / 2)] ?? 0;
			const max = flushes.at(-1) ?? 0;
			setPerf(
				`commits=${commits.current} rowRenders=${rowRenderCount.current} rows=${visible.length} flushes=${flushes.length} flushP50=${p50.toFixed(2)}ms flushMax=${max.toFixed(2)}ms settledUpdates=${streamDiagnostics.settledAssistantUpdate} seedDeltasWithheld=${streamDiagnostics.seededDeltaWithheld} staleUpdateFrameDropped=${streamDiagnostics.staleUpdateFrameDropped} idlessFrameRefused=${streamDiagnostics.idlessFrameRefused}`,
			);
			performance.clearMeasures("lop:transcript:flush");
		}, 1000);
		return () => window.clearInterval(timer);
	}, [perfHudEnabled, visible.length]);

	/*
	 * What this view PAINTS: the pane's own line, unless a caller handed one in.
	 * `undefined` is "no override" and `null` is "paint none", so the test is
	 * against `undefined` rather than against truthiness — the child reader is the
	 * one caller that supplies either, and it is the one case the derivation above
	 * cannot answer (see the prop's docstring). No memo: this is a choice between
	 * two values that are already computed, and only `paneWorking` costs anything.
	 */
	const working = workingLine === undefined ? paneWorking : workingLine;
	// Only this pane's own responding rung is backed by visible prose. A child
	// override reports its activity independently of the durable rows we show.
	const proseTail =
		workingLine === undefined && working?.phase === "responding"
			? shownRecords.at(-1)
			: undefined;
	const prose =
		proseTail?.kind === "assistant" && proseTail.streaming
			? {
					key: JSON.stringify([foldKey, transcript.viewEpoch, proseTail.id]),
					length: proseTail.text.length,
				}
			: undefined;
	/* The widen's paint count reads these (see `widenInputs`): the collapse's own
	 * liveness rule, stated once here and reused by the plan below, the mounted
	 * size the widen measures from, and the reader's display mode — the same value
	 * the plan below is handed, so the step cannot measure a paint the reader is not
	 * looking at (M1/Q1). */
	widenInputs.current = {
		live: paneIsLive,
		openRuns,
		inlineBoundaryAfter,
		mode: parseTranscriptDisplayMode(transcriptDisplayMode),
		watchedRunId: watchedRun,
		hasMore: Boolean(transcript.hasMore),
		mounted: alignSize,
	};

	/*
	 * THE READER'S FOCUS, tracked for the collapse's own guard (the model's
	 * `focusHold`): the record id of the row holding `document.activeElement`
	 * inside the scroller. Focus EVENTS rather than a render-time DOM read, so
	 * the value is React state and a focus move is a re-render the plan can
	 * answer; `null` means "focus is not in a row". A CLICK IS ALSO A FOCUS
	 * (agent review round 1, NIT-1): in Chromium, pressing a control focuses
	 * it, so a pointer reader who just clicked a row's button holds that run
	 * open exactly as a keyboard reader does — the guard makes them the same
	 * promise (a collapse never unmounts the focused row) and releases it the
	 * same way, when focus moves on. The bar is excluded deliberately: it
	 * carries `data-record-id` too (its anchor row's), and a reader focusing a
	 * bar's button must not hold that bar's run open — the bar is not a row
	 * being hidden, it IS the collapse.
	 */
	const [focusedRecordId, setFocusedRecordId] = useState<string | null>(null);
	const [selectionActive, setSelectionActive] = useState(false);
	useLayoutEffect(() => {
		const read = () => {
			const selection =
				typeof window === "undefined" ? null : window.getSelection();
			setSelectionActive(
				Boolean(selection?.toString()) &&
					Boolean(
						selection?.rangeCount &&
							containerRef.current &&
							selection.getRangeAt(0).intersectsNode(containerRef.current),
					),
			);
		};
		document.addEventListener("selectionchange", read);
		/*
		 * A traced switch mount skips the mount-time read: in Blink
		 * `Selection.toString()` can force the selection layout pass over the pane
		 * the click commit just wrote, in the click task after `routed`. A freshly
		 * mounted pane
		 * cannot hold the reader's selection yet (the departed pane's nodes are
		 * gone), so the initial `false` is already the answer; every later change
		 * arrives through `selectionchange`.
		 */
		if (switchMount.current !== true) read();
		return () => document.removeEventListener("selectionchange", read);
	}, [containerRef]);

	const selection =
		typeof window === "undefined" ? null : window.getSelection();
	const selectedNode = selection?.anchorNode ?? selection?.focusNode;
	const selectedElement =
		typeof Element !== "undefined" && selectedNode instanceof Element
			? selectedNode
			: selectedNode?.parentElement;
	const selectedRecord = selectionActive
		? selectedElement?.closest<HTMLElement>("[data-record-id]")
		: null;
	const selectedRecordId = selectedRecord?.hasAttribute("data-run-ids")
		? null
		: (selectedRecord?.dataset.recordId ?? null);

	const handleTranscriptFocus = useCallback(
		(event: FocusEvent<HTMLDivElement>) => {
			const row = (event.target as Element).closest("[data-record-id]");
			setFocusedRecordId(
				row === null || row.closest("[data-turn-summary]") !== null
					? null
					: row.getAttribute("data-record-id"),
			);
		},
		[],
	);
	const handleTranscriptBlur = useCallback(
		(event: FocusEvent<HTMLDivElement>) => {
			const next = event.relatedTarget as Node | null;
			if (next === null || !event.currentTarget.contains(next)) {
				setFocusedRecordId(null);
			}
		},
		[],
	);

	/*
	 * THE BLANK-SPACE CLICK, AND ITS GUARDS (issue #661).
	 *
	 * A press on empty transcript space focuses nowhere today, so the next
	 * keystroke reaches nobody until the reader clicks the box - and the box is
	 * the only sensible target for a press that landed on no control. The policy
	 * is `transcript-focus.ts`'s; what lives here is the DOM half: the press's
	 * origin and the selection state BEFORE the browser collapses it. That
	 * recording is the whole reason the handlers are on the container rather
	 * than one `onClick`: by click time a press-time selection is already gone,
	 * and a click carries no memory of where the pointer came from.
	 *
	 * The recording is deliberately silent - no preventDefault, no focus call,
	 * no state that re-renders - so every existing handler receives the reader's
	 * gesture exactly as it did.
	 */
	const pressRef = useRef<{
		x: number;
		y: number;
		/** Whether a transcript selection existed before the browser collapsed it. */
		hadSelection: boolean;
		/** Whether the press began on a control (see `clickTargetIsControl`). */
		onControl: boolean;
	} | null>(null);
	/** When the last wheel notch arrived; the click's own scroll-gesture read. */
	const wheelAtRef = useRef(Number.NEGATIVE_INFINITY);

	/*
	 * Whether non-collapsed text is selected INSIDE this transcript. Scoped to
	 * the container because a selection elsewhere - the sidebar, the composer,
	 * another pane - is not the gesture this guard exists for, and because a
	 * selection in the transcript is the one a click here is about to
	 * collapse.
	 */
	const selectionInsideTranscript = useCallback((): boolean => {
		const selection =
			typeof window === "undefined" ? null : window.getSelection();
		const region = containerRef.current;
		if (!selection || selection.isCollapsed || !region) return false;
		const node = selection.anchorNode ?? selection.focusNode;
		return node !== null && region.contains(node);
	}, [containerRef]);

	const handleTranscriptPointerDown = useCallback(
		(event: PointerEvent<HTMLDivElement>) => {
			/*
			 * Primary presses only: a right- or middle-click is not the gesture
			 * this rule answers, and it must not leave a recording behind for a
			 * click that never comes.
			 */
			if (event.button !== 0) {
				pressRef.current = null;
				return;
			}
			pressRef.current = {
				x: event.clientX,
				y: event.clientY,
				hadSelection: selectionInsideTranscript(),
				onControl: clickTargetIsControl(event.target),
			};
		},
		[selectionInsideTranscript],
	);

	const handleTranscriptWheel = useCallback(() => {
		wheelAtRef.current = performance.now();
	}, []);

	const handleTranscriptClick = useCallback(
		(event: MouseEvent<HTMLDivElement>) => {
			const press = pressRef.current;
			pressRef.current = null;
			/*
			 * A press another handler already answered is left alone:
			 * `defaultPrevented` is the "someone got here first" tell the
			 * palette shortcut documents, and the surface that consumed the
			 * gesture owns it.
			 */
			if (event.defaultPrevented) return;
			const verdict = transcriptClickVerdict({
				controlPress:
					clickTargetIsControl(event.target) || press?.onControl === true,
				modalOpen: modalIsOpen(document),
				pressHadSelection: press?.hadSelection === true,
				selectionNotCollapsed: selectionInsideTranscript(),
				shiftExtends: event.shiftKey,
				dragged:
					press !== null &&
					Math.hypot(event.clientX - press.x, event.clientY - press.y) >
						TRANSCRIPT_DRAG_SLOP_PX,
				scrolledRecently: wheelWithinGuard(
					wheelAtRef.current,
					performance.now(),
				),
			});
			/*
			 * The composer's own door (`composer-field.ts`), the hand-off the
			 * Quote toolkit already uses from this component's tree: it is the
			 * single place focus is given - the ask gate's "the user took the
			 * box" flag reset included - and a no-op when no composer is
			 * mounted (a story, a pane without one).
			 *
			 * THE TRADE, named because it is the one a reader hits: focus leaving
			 * for the composer means the transcript's own KEYBOARD paging (Space,
			 * PageUp, the arrows - the keys `use-scroll-paging.ts` listens for)
			 * now lands in the textarea, so a reader who scrolls by keyboard
			 * after a click types spaces instead. The scroller stays reachable
			 * with Tab/F6, and the alternative - leaving the caret on the
			 * scroller - is the "my keystrokes go nowhere" state #661 exists to
			 * remove (design round 2, U2). The flag reset is the door's own
			 * contract read literally: a hand-off makes the box ours again, so a
			 * gate advancing on its own schedule may claim focus for its next
			 * question, the same as after a press into the empty box.
			 */
			// A click on a choice card's heading/legend is a request to use
			// that card. Keep the existing hand-off for ordinary transcript prose.
			if (
				verdict === "focus" &&
				event.target instanceof Element &&
				event.target
					.closest("[data-inline-card]")
					?.querySelector("[data-inline-choices]")
			) {
				event.currentTarget.focus({ preventScroll: true });
				return;
			}
			if (verdict === "focus") focusComposer(conversationId);
		},
		[selectionInsideTranscript, conversationId],
	);

	/*
	 * THE TURN COLLAPSE (§4.5), computed beside the fold groups and the feet: one
	 * pure plan (`turn-collapse-model.ts`) over the same `visible` rows the list
	 * renders, so a bar can only ever summarise rows that are loaded and on
	 * screen. `live` is the liveness the working line and the folds read; the
	 * model applies it to the newest run's IN-FLIGHT CYCLE only (the rows after its
	 * last settled close), so a finished turn above the reader's place still
	 * collapses while a later turn streams, and a sequence the reader already saw
	 * condense stays condensed when a wake / peer message / job result starts the
	 * next cycle in the same run (operator report, 2026-10-01).
	 */
	// Active shimmer tracks actual live execution, decoupled from a parked gate,
	// terminal transport unavailability, and stale settle-latch history.
	const paneActiveTurn = !paneUnavailable && gate === null && working !== null;
	const paneActiveBlocked = paneUnavailable || gate !== null;
	// Epoch-ms start of the currently executing invocation (`frontend.activity_started_at`).
	// Derived from the scalar field rather than `frontend` so unrelated frontend
	// updates never invalidate `collapseInputs`.
	const activeTurnStartedAtMs = epochMsFromSeconds(
		frontend?.activity_started_at,
	);
	const collapseInputs = useMemo(
		() => ({
			live: paneIsLive,
			activeTurn: paneActiveTurn,
			activeTurnStartedAtMs,
			activeBlocked: paneActiveBlocked,
			canFoldLiveJobResult,
			focusHold: focusedRecordId ?? selectedRecordId,
			openRuns,
			inlineBoundaryAfter,
			/*
			 * THE SETTLE LATCH (operator report, 2026-10-16; the model's
			 * `watchedRunId` option carries the full account): the run this pane has
			 * watched live, so a dip in `live` - the runtime's `frontend.streaming`
			 * reading false for a beat at a tool-segment boundary - cannot condense
			 * the rows the reader is watching and the re-entry cannot hand them back.
			 * Read from a store keyed by conversation and refreshed on a session
			 * switch above, so switching away and back restores the protection.
			 */
			watchedRunId: watchedRun,
			/*
			 * THE READER'S DISPLAY MODE (issue #756), read HERE and parsed on the way
			 * in: the store rehydrates past its setters, so a token this build does
			 * not know must land on the default rather than reach the partition.
			 * `parseTranscriptDisplayMode` is the one judge of that (the read-side
			 * pattern `parseSidebarView` sets one surface over).
			 */
			mode: parseTranscriptDisplayMode(transcriptDisplayMode),
			/*
			 * The server's facts (see the prop): in the SAME object the plan and its
			 * input signature both read, so the bar's text and the memo key that
			 * decides when it is recomputed cannot disagree about what the facts are.
			 * `undefined` rather than an empty map for "no facts", so an absent
			 * `openFrame` leaves the option exactly as absent as it was.
			 */
			runFacts: openFrame?.runs,
			/*
			 * THE PAGE THOSE FACTS CAME WITH (agent review round 3, B2): the identity the
			 * plan needs to tell a row the wire's figure already counted from one that
			 * arrived after the page was published. In the same options object as the
			 * facts because the two are one reading of one page, and `undefined` for a
			 * pane with no facts at all keeps the option exactly as absent as it was.
			 */
			factPage: openFrame?.page,
			/*
			 * WHETHER THIS READER HIDES CROSS-SESSION ROWS (agent review round 1, F2).
			 * The plan's rows are already filtered by `visibleRecords(…, hide)` above;
			 * this tells the model that the SERVER's totals count rows this reader does
			 * not have on screen, so a fact's count cannot be taken as-is and, where it
			 * cannot be split, must not be taken at all.
			 */
			hideCrossSession: hide,
			/*
			 * OLDER ROWS EXIST (architect ruling): the paging state says a page above
			 * the loaded head is still to come (`hasMore`) or the render window is
			 * hiding rows that are loaded (`hidden`). Either way the head of this
			 * list is a CUT, not the conversation's start, and the plan must not
			 * read a receipt at the edge as the run's opening content. In the plan's
			 * options key, so a page landing re-plans.
			 */
			olderRowsExist: olderRowsThanWindow(
				transcript.hasMore || cachedOlderRowsExist,
				hidden,
			),
		}),
		[
			cachedOlderRowsExist,
			focusedRecordId,
			selectedRecordId,
			hide,
			hidden,
			openFrame,
			openRuns,
			inlineBoundaryAfter,
			paneActiveBlocked,
			paneActiveTurn,
			activeTurnStartedAtMs,
			paneIsLive,
			transcript.hasMore,
			transcriptDisplayMode,
			watchedRun,
		],
	);
	/*
	 * THE PLAN'S INPUT SIGNATURE (UI perf audit P1; PR-6). The rows half is the
	 * one computed above and shared with the feet; this adds the options half.
	 * Keying the plan on the pair is what makes it ONE PLAN PER STRUCTURAL
	 * PASS: a token that only lengthens an answer's text moves neither half, so
	 * it buys no plan at all. The join itself lives in the model
	 * (`collapsePlanInputKey`) rather than being re-spelled here, so the two
	 * halves cannot drift apart.
	 */
	const collapseKey = useMemo(
		() => collapsePlanInputKey(rowsKey, collapseInputs),
		[collapseInputs, rowsKey],
	);
	/*
	 * `live` is the newest run's UNSETTLEDNESS, and it has two halves here,
	 * not one (design review round 1, D3): the working line covers a turn
	 * being written, and the READER GATE covers a turn parked on a question -
	 * the working line deliberately stands down while the question dock holds
	 * the stage, so a rule that read only `working` condensed a parked turn
	 * and un-condensed it when the call resumed, with no reader action.
	 *
	 * `focusHold`/`openRuns` are the focus guard's inputs (see
	 * `focusedRecordId` above): a run that would unmount the row the reader's
	 * keyboard focus is in stands open until the focus moves on. Both travel
	 * through `collapseInputs` and are in `collapseKey`.
	 */
	// biome-ignore lint/correctness/useExhaustiveDependencies: rebuilt from `visible`/`collapseInputs` only when the input signature above moves; a `visible` dependency would re-plan the whole window on every streamed token, which is the per-token cost this memo exists to remove.
	const collapse = useMemo(() => {
		// The plan's own span (remote-lag close-out instrumentation): on the open
		// path the plan re-runs over the freshly landed window, and the 440 ms task
		// it belongs to is split by this measure plus `lop:transcript:flush` and
		// the render mark beside them.
		performance.mark("lop:transcript:plan:start");
		// Re-evaluate translated bar summaries (`proseSummary`, `label`, `title`)
		// whenever the active locale switches live.
		void locale;
		const plan = collapsePlan(visible, collapseInputs);
		const episodes = plan.runs.flatMap((run) => run.segments);
		const priorQgTailKeys = internalEpisodeKeys.current.priorQgTailKeys;
		const priorQgMountKeys = internalEpisodeKeys.current.priorQgMountKeys;
		const focusHold = collapseInputs.focusHold;
		// Any collapsed (or internal) segment that held a `qg:` key is eligible
		// to keep that key across transitions (`appendable: true -> false`), so
		// neither a live tool bar settling nor a new run opening below unmounts
		// and remounts `<TurnSummary>`.
		const isEligibleForQgRetention = (segment: SegmentPlan): boolean => {
			if (segment.internal != null || segment.collapsed) return true;
			if (focusHold === null || !segment.segmentIds.includes(focusHold))
				return false;
			const prior = priorQgTailKeys.get(segment.firstId);
			if (prior !== undefined && openRuns.has(prior.key)) return true;
			const priorOwner = internalEpisodeKeys.current.evidence.owners.get(
				segment.firstId,
			);
			if (priorOwner !== undefined && priorOwner.ordinal >= 0) {
				const priorKey = internalEpisodeKeys.current.evidence.keys.get(
					priorOwner.ordinal,
				);
				if (priorKey !== undefined && openRuns.has(priorKey)) return true;
			}
			return false;
		};
		const identities = episodes.map((segment) => ({
			...segment,
			eligible: isEligibleForQgRetention(segment),
		}));
		function* visibleIds() {
			for (const row of visible) yield row.record.id;
		}
		const retained = retainInternalEpisodeKeys(
			internalEpisodeKeys.current.evidence,
			identities,
			{ currentIdsUnique: true, outsideCurrentIds: visibleIds() },
		).episodes;
		for (let i = 0; i < episodes.length; i += 1) {
			const segment = episodes[i];
			const oldKey = retained[i].key;
			if (oldKey === segment.key) continue;
			segment.key = oldKey;
			if (openRuns.has(oldKey)) segment.collapsed = true;
		}
		// Build ownership index so tail continuity recognizes when a trailing
		// non-paintable row (e.g. an empty `message_start` placeholder) exits a
		// segment to become a visible streaming answer row rather than splitting
		// into another segment.
		const segmentRowOwners = new Set<string>();
		for (const segment of episodes) {
			for (const id of segment.segmentIds) segmentRowOwners.add(id);
		}
		const usedKeys = new Set(episodes.map((segment) => segment.key));
		const mountKeyOfFirst = (segment: SegmentPlan): string | undefined => {
			const firstRecord = segment.rows[0]?.record;
			return firstRecord?.kind === "tool" ? firstRecord.mountKey : undefined;
		};
		// 1. Preserve live `qg:` bar key across leading-tool compose promotion
		// (`tool:compose:0` -> `tool:call_xyz`) via the tool record's stable
		// `mountKey`, keeping DOM identity and `<IntentShimmer>` phase intact.
		if (priorQgMountKeys.size > 0) {
			for (const segment of episodes) {
				if (!segment.collapsed) continue;
				const mk = mountKeyOfFirst(segment);
				if (!mk) continue;
				const priorKey = priorQgMountKeys.get(mk);
				if (priorKey && priorKey !== segment.key && !usedKeys.has(priorKey)) {
					usedKeys.delete(segment.key);
					segment.key = priorKey;
					usedKeys.add(priorKey);
				}
			}
		}
		// 2. Stabilize collapsed `qg:` bars when either a streaming/settled
		// answer appends inside the SAME run OR a new run opens below (`qg:` ->
		// `seg:`), so `<TurnSummary>` never unmounts/remounts across
		// `tool #1 -> tool #N -> answer streaming -> settled -> next turn`.
		if (priorQgTailKeys.size > 0) {
			const matchesPriorTail = (
				priorIds: readonly string[],
				currentIds: readonly string[],
			): boolean => {
				if (sameStringArray(priorIds, currentIds)) return true;
				if (currentIds.length === 0 || currentIds.length > priorIds.length) {
					return false;
				}
				for (let k = 0; k < currentIds.length; k += 1) {
					if (priorIds[k] !== currentIds[k]) return false;
				}
				for (let k = currentIds.length; k < priorIds.length; k += 1) {
					if (segmentRowOwners.has(priorIds[k])) return false;
				}
				return true;
			};
			for (const segment of episodes) {
				if (!segment.key.startsWith("seg:")) continue;
				const prior = priorQgTailKeys.get(segment.firstId);
				if (
					prior &&
					!usedKeys.has(prior.key) &&
					matchesPriorTail(prior.segmentIds, segment.segmentIds)
				) {
					usedKeys.delete(segment.key);
					segment.key = prior.key;
					usedKeys.add(prior.key);
					if (openRuns.has(prior.key)) segment.collapsed = true;
				}
			}
		}
		for (const run of plan.runs) {
			run.collapses = run.segments.some((segment) => segment.collapsed);
			run.hidden = run.segments
				.filter((segment) => segment.collapsed)
				.flatMap((segment) => segment.rows);
			const firstBar = run.segments.find((segment) => segment.collapsed);
			if (firstBar !== undefined) run.gap = firstBar.gap;
		}
		// Iterate newest-to-oldest so capping at 128 retains the newest bars.
		const nextQgTailKeys = new Map<
			string,
			{ key: string; segmentIds: readonly string[] }
		>();
		const nextQgMountKeys = new Map<string, string>();
		for (
			let i = episodes.length - 1;
			i >= 0 && nextQgTailKeys.size < 128;
			i -= 1
		) {
			const segment = episodes[i];
			if (segment.collapsed && segment.key.startsWith("qg:")) {
				nextQgTailKeys.set(segment.firstId, {
					key: segment.key,
					segmentIds: segment.segmentIds,
				});
				const mk = mountKeyOfFirst(segment);
				if (mk) nextQgMountKeys.set(mk, segment.key);
			}
		}
		internalEpisodeKeys.current = {
			sessionId: conversation,
			viewEpoch: transcript.viewEpoch,
			evidence: captureInternalEpisodeIdentity(
				episodes.map((segment) => ({
					key: segment.key,
					segmentIds: segment.segmentIds,
					eligible:
						segment.internal != null ||
						segment.collapsed ||
						(focusHold !== null &&
							segment.segmentIds.includes(focusHold) &&
							openRuns.has(segment.key)),
				})),
				openRuns,
				focusedRecordId,
				visibleIds(),
			),
			priorQgTailKeys: nextQgTailKeys,
			priorQgMountKeys: nextQgMountKeys,
		};
		performance.mark("lop:transcript:plan:end");
		performance.measure(
			"lop:transcript:plan",
			"lop:transcript:plan:start",
			"lop:transcript:plan:end",
		);
		performance.clearMarks("lop:transcript:plan:start");
		performance.clearMarks("lop:transcript:plan:end");
		performance.clearMeasures("lop:transcript:plan");
		return plan;
	}, [collapseKey, conversation, transcript.viewEpoch, locale]);
	collapseRef.current = collapse;
	// Auto-hydrate visible unhydrated bars whose key is already remembered open
	// in `openRuns` (e.g. restored from `turn-collapse-open.ts` after a paint
	// cache trim or session revisit) so pre-expanded bars never sit open over
	// empty space.
	useEffect(() => {
		if (!onExpandSpan) return;
		for (const run of collapse.runs) {
			for (const segment of run.segments) {
				if (!segment.collapsed || !openRuns.has(segment.key)) continue;
				const spans =
					segment.collapsedSpans ??
					(segment.collapsedSpan ? [segment.collapsedSpan] : []);
				for (const span of spans) {
					if (span.continuationAfterId !== undefined) continue;
					if (spanAutoRequestedRef.current.has(span.spanStartId)) continue;
					if (spanStatusRef.current[span.spanStartId] !== undefined) continue;
					requestSpanExpand(
						segment.firstId,
						span.spanStartId,
						span.spanEndId,
						undefined,
						"open",
						beforeAutoCommit,
					);
				}
			}
		}
	}, [
		beforeAutoCommit,
		collapse.runs,
		onExpandSpan,
		openRuns,
		requestSpanExpand,
	]);
	/*
	 * THE SETTLE LATCH'S WRITE (operator report, 2026-10-16; the model's
	 * `watchedRunId` option). While the pane reads live, the newest run on screen
	 * is one the reader is watching being written, so its LEADING VISIBLE ROW id
	 * is latched - in the store (survives a switch away and back) and in state
	 * (the plan's next passes read it through `collapseInputs`, so a dip cannot
	 * slip between the write and the read). Idempotent: every live pass writes
	 * the same id while the window holds still, a changed id means the pane is
	 * watching a NEWER run now, and a setState with an unchanged value is React's
	 * own bail-out.
	 *
	 * WHY THE LEADING ROW - AND WHY A SLICE-RELATIVE ONE IS SAFE TO WRITE. It is
	 * the one anchor a live run's re-keying cannot rename (a run keys on its last
	 * row while being written and on its answer once settled; see `collapsePlan`'s
	 * option). The window does move - the snap can grow the slice into the run's
	 * true head on the dip frame itself - so the rows this reads are the SLICE's
	 * rows; that is why the model's check is CONTAINMENT over the run's own rows
	 * rather than an equality at the opening index (agent review round 1, R1-1:
	 * an equality read the true opening on the dip frame, missed the cut-edge id
	 * written here, and the reported alternation survived for tall newest runs).
	 * A pass with no live reading, or with no run yet, writes nothing: the latch
	 * is armed by a live pass alone, which is what leaves a fresh pane - a reload,
	 * a first open of a finished transcript - holding no latch and arriving
	 * collapsed exactly as today.
	 */
	/*
	 * THE SECOND ARMING CONDITION: A RUN THAT GREW IS BEING WRITTEN (operator
	 * report, 2026-10-21: the conversation "briefly flicker[s] some different
	 * text on for a frame or two", captured as the same turn's rows visible and
	 * then replaced by its bar and back again).
	 *
	 * WHY THE FLAG ALONE IS NOT ENOUGH. The model's `anchored` reads
	 * `live || watched || runStatesItsOwnLiveness`, and in the gap BETWEEN two
	 * calls a turn has no streaming row and no in-flight call - so the plan falls
	 * back to the pane's instantaneous `live`. A live turn with settled rows and
	 * no closing answer then paints as a bar when the flag dips and as rows when
	 * it returns (`turn-collapse-model.test.mjs`'s dip case), and the latch is
	 * the only thing that stops it - but the latch is armed by a LIVE pass alone.
	 * A pane that never caught a live pass for this run (a re-render that missed
	 * the window, a mount that arrived between calls, a session the pane opened
	 * with the flag already down) holds no latch, so every dip alternates the
	 * whole turn for as long as the reader watches.
	 *
	 * WHAT ARMS IT. The newest run gaining a row is not a sample of a flag: rows
	 * are APPENDED to a run only while it is being written, and a finished turn's
	 * rows never grow under a mounted pane. So growth since the pass this pane
	 * last saw is a fact about the data, and it licenses the same latch the flag
	 * does. A run with its closing answer already landed is excluded: a later row
	 * after a delivered answer opens a new cycle, not a turn still being written.
	 *
	 * THE FIRST LOOK NEVER ARMS. The baseline is taken without writing, which is
	 * what keeps a fresh pane - a reload, a first open of a finished transcript -
	 * holding no latch and arriving collapsed exactly as before; only growth
	 * OBSERVED (a later pass on the same conversation) can arm.
	 */
	/*
	 * `seen` is a FIELD, not an inference from `session`: the conversation id is
	 * itself nullable (the child reader mounts with `frontend: null`), so a
	 * `session !== conversation` test read a null-conversation mount as a second
	 * look and armed on its first pass (agent review round 1, M1).
	 */
	// Persist the synchronously latched `watchedRun` to the conversation-scoped
	// module store so switching away and back restores the same protection.
	useEffect(() => {
		if (watchedRun !== null) writeWatchedRun(conversation, watchedRun);
	}, [conversation, watchedRun]);
	/*
	 * THE WALK'S CUT-RUN KEY (UI perf audit A3, corrected by review round 1 R1).
	 * The completion walk below asks "is there a run whose bar is PAINTED and
	 * whose opening user row is not in the STORE?" — and the `collapsePlan` right
	 * above already answers the PAINTED half. That is the plan the list paints
	 * from, so the walk reads its answer instead of building a second plan over
	 * the whole store on every transcript update.
	 *
	 * THE PLAN IS OVER `visible`, THOUGH, SO IT CANNOT ANSWER THE STORE HALF.
	 * R1's counterexample: a settled run taller than the snap's 720-row allowance
	 * keeps the ordinary snap, so the raw edge sits inside it and the plan reads
	 * `opensWithUserRow: false` while the store holds the run whole — a "cut" the
	 * walk can never resolve, because a prepend shifts the edge and the run's head
	 * equally. `alignWalkRunKeyConfirmed` closes that: the plan's key stands only
	 * when the store's own run under the same edge is head-cut and is the same run.
	 *
	 * KEYING THE EFFECT ON THIS STRING, NOT ON `rows`, IS THE PERF FIX: a streaming
	 * flush moves `rows` on every frame, so the effect used to re-run — and pay a
	 * whole-store `collapsePlan` — on each one even when no run it can act on had
	 * changed. Store confirmation uses the same top run as the window snap;
	 * the plan key short-circuits to null when no cut bar is painted.
	 */
	const alignWalkKey = useMemo(
		() =>
			/*
			 * THE BUDGETED FIRST COMMIT IS A SLICE, NOT THE STORE'S VIEW
			 * (perf/switch-row-budget, review round 1 MAJOR-1). While the
			 * first-paint row budget caps `visible` to the newest rows, the plan
			 * above is built over a suffix of the store: its leading run reads
			 * `opensWithUserRow: false` only because the budget cut it, and a
			 * completed run shorter than the cached window collapses as partial -
			 * which armed the completion walk and called `onLoadOlder()` inside the
			 * click commit on every seeded switch whose cut landed mid-run. The
			 * released commit plans over the real window, so the walk waits for it
			 * (the same gate the settle announcement takes).
			 */
			switchFirstPaintPending
				? null
				: alignWalkRunKeyConfirmed(collapse, storeTopRun, openRuns),
		[collapse, storeTopRun, openRuns, switchFirstPaintPending],
	);
	/*
	 * The walk's clock wake (agent review round 1, R2): `mayAutoWalk` is a stable
	 * callback whose VALUE moves with time alone, so a walk waiting only on the
	 * input debounce has nothing to re-run it. Bumping this tick from a one-shot
	 * timer re-runs the effect exactly once when the debounce has had time to
	 * expire; see the arm in the effect below.
	 */
	const [walkClockTick, setWalkClockTick] = useState(0);

	/*
	 * THE COMPLETION WALK (loader-continuity 1b, design spec section 7): a
	 * settled turn finishes its own condensation instead of waiting for the
	 * reader to scroll the head in page by page.
	 *
	 * WHEN the edge sits inside a run whose head the FETCHED rows cut off, the
	 * snap has no boundary to land on and the bar can only describe the loaded
	 * span — no real action count, no `Took` clause. The walk fetches that head,
	 * one page per invocation, for as long as the decision's clauses hold: the
	 * run is still cut AND the backend has more, no page is in flight, every
	 * page so far applied, and the reader is following the tail with no recent
	 * input (`mayAutoWalk` — the hook's own geometry and input clock, never a
	 * re-derivation here).
	 *
	 * WHY ONE PAGE PER INVOCATION rather than a loop, and why the effect's own
	 * dependency list is the walk's clock: a landing flips `loadingOlder` and, when
	 * it completes the run, moves `alignWalkKey` to null, so the effect re-runs by
	 * itself once per page — the same shape the flat two-page budget had, with the
	 * pages counted instead of capped at two. A loop inside the effect would walk
	 * the whole bound in one commit and hand the reader twelve pages of history as
	 * one uninterruptible act.
	 *
	 * WHY IT STOPS RATHER THAN RETRIES on a non-`applied` outcome: a failure
	 * already owns the failed row and the automatic retry budget (rule G), and a
	 * walk that kept asking through a failure is the operator's "keeps loading in
	 * chunks" loop. `halted` is the walk's own memory of that, cleared with the
	 * rest of it on a session change — the reader's next act re-arms everything.
	 *
	 * THE DEPENDENCIES ARE THE KEY AND THE DECISION'S OWN INPUTS (UI perf audit
	 * A3). `rows` and `alignSize` used to sit here as re-run triggers; the key now
	 * carries everything either of them stood for — it is rebuilt from the plan,
	 * which is built over `visible` (so a window move is already in it) — and
	 * `loadingOlder` is the once-per-page clock the walk actually advances on.
	 * Listing `paneIsLive`/`openRuns` separately would be redundant for the same
	 * reason: the plan folds both.
	 *
	 * `walkClockTick` is the same CLASS of dependency the old `alignSize` was: a
	 * RE-RUN TRIGGER, not a value this body reads. `mayAutoWalk` moves with time
	 * while its identity does not, so without a dependency that changes there is
	 * nothing to re-decide a walk that is only waiting on the input debounce (the
	 * arm below explains why that cannot wait for an unrelated transition).
	 */
	// biome-ignore lint/correctness/useExhaustiveDependencies: `walkClockTick` is a re-run trigger (the settle wake), not a value this body reads; see the note above
	useEffect(() => {
		/*
		 * WHOSE WALK THIS IS (1b/B). The run with a condensed, head-cut bar owns the
		 * budget, and moving to a different such run starts a fresh one — that is what
		 * lets a later settled turn complete its own bar in a long-lived conversation.
		 * The same run keeps its spent budget, so no run is walked twice for the same
		 * content. `widenInputs` is the render's own collapse inputs (the same ones
		 * the widen and the plan read), so "condensed" here means the bar the reader
		 * is looking at.
		 */
		// A completed head ends both the reads and their debounce wakes. The
		// remembered key survives only to preserve spent/failed state if the
		// same run becomes cut again; it is not evidence of a current cut.
		if (alignWalkKey === null) return;
		const state = alignWalkStateFor(alignWalk.current, alignWalkKey);
		const mayWalk = mayAutoWalk();
		const decision = alignWalkDecision(state.spent, {
			hasMore: Boolean(transcript.hasMore),
			loadingOlder,
			headCut: true,
			mayWalk,
			halted: state.halted,
		});
		alignWalk.current = { ...state, spent: decision.spent };
		if (!decision.fetch) {
			/*
			 * THE CLOCK IS NOT A DEPENDENCY (agent review round 1, R2). `mayAutoWalk`
			 * reports `performance.now() - lastInputAt >= SETTLE_MS`, so its VALUE
			 * moves with time alone while its identity (the dependency) does not. A
			 * walk that is complete but for the settle would therefore never be
			 * re-decided: the old dependency list re-ran on every streaming commit
			 * (`rows` was fresh per flush), and this one keys on the run instead. So
			 * the walk wakes ITSELF: one one-shot timer, armed only while a cut run is
			 * painted, more is available, no page is in flight, the budget is unspent
			 * and the debounce is the only missing clause — exactly the state that
			 * would otherwise wait for an unrelated transition. The tick re-runs this
			 * effect; a real transition re-runs it first and the cleanup drops the
			 * timer.
			 */
			const clockOnlyRefusal =
				Boolean(transcript.hasMore) &&
				!loadingOlder &&
				!state.halted &&
				!mayWalk &&
				/*
				 * …AND THE TAIL, not just the clock (agent review round 2, R2-1).
				 * `mayWalk` is false for TWO reasons — the debounce is still running OR the
				 * reader is off the tail — and only the first is a clock this wake can
				 * change. Arming on `!mayWalk` alone re-armed the timer forever for an
				 * off-tail reader while a cut bar was painted: nothing would ever satisfy
				 * it, and `spent` never grew (no fetch), so the loop could not even bound
				 * itself. Off the tail the walk waits for a real transition, as it did
				 * before this wake existed.
				 */
				followingTail() &&
				alignWalk.current.spent < ALIGN_WALK_MAX_PAGES;
			if (!clockOnlyRefusal) return;
			const wake = window.setTimeout(
				() => setWalkClockTick((tick) => tick + 1),
				SETTLE_MS,
			);
			return () => window.clearTimeout(wake);
		}
		const dispatchedFor = alignWalkKey;
		void walkLoadOlder().then((applied) => {
			/*
			 * A walk page that did not apply halts the walk. `applied` is the boolean
			 * form of the SAME single-flight ask the reader's own pump uses
			 * (`createOlderLoader`), so the walk and a gesture can never be waiting on
			 * two pages at once.
			 *
			 * THE KEY IS RE-CHECKED FIRST (agent review round 1, R1-2). A page can
			 * resolve after the window has moved to a DIFFERENT cut run, and halting
			 * whichever run is current then refuses that run's walk for its whole life
			 * although none of its own pages failed — its bar would stay partial with
			 * no reader-visible reason. Only the run that spent the ask may be halted
			 * by its outcome.
			 */
			if (!applied && alignWalk.current.key === dispatchedFor) {
				alignWalk.current = { ...alignWalk.current, halted: true };
			}
		});
	}, [
		alignWalkKey,
		loadingOlder,
		transcript.hasMore,
		walkLoadOlder,
		mayAutoWalk,
		followingTail,
		walkClockTick,
	]);

	/*
	 * THE SETTLE ANNOUNCEMENT (polite). A bar appearing is a transition the
	 * reader did not initiate — rows readable a moment ago are unmounted — and
	 * nothing on screen says so out loud. ONE `<output aria-live="polite">`
	 * states each newly appeared bar in the bar's own words. Two skips keep it
	 * about SETTLES rather than loads: the first pass that has any runs
	 * initialises without announcing (opening a conversation is a load), and a
	 * session switch re-arms that skip (the transcript component outlives a
	 * conversation switch). A reader's own press never reaches here: it changes
	 * the reader's expansion, not which runs collapse.
	 *
	 * A WINDOW REVEAL IS NOT A SETTLE EITHER (agent review round 1, MAJOR-1).
	 * The window only ever GROWS, and every step of that growth presents bars
	 * for runs the previous pass never held — a scroll-up widen, the open's
	 * snap, a jump's mount. A set-difference against the previous pass's keys
	 * announced every one of them ("ten announcements on a widen, zero
	 * settles", the reviewer's probe-widen-announce.test.mjs), while nothing
	 * the reader could see was unmounted: those runs were folded before the
	 * reader ever saw them unfold. So an utterance must also find the run
	 * PRESENT in the previous pass — sharing at least one row with it — which
	 * is exactly "its rows were on screen a moment ago". The row-id test also
	 * bridges the live→settled KEY JUMP: a run being written keys on its last
	 * row and a settled one on its answer, but its rows are the same rows.
	 * Window-entered bars are absorbed into `keys` silently, so a later reveal
	 * of the same run stays quiet.
	 */
	const [condenseAnnouncement, setCondenseAnnouncement] = useState("");
	useEffect(() => {
		/*
		 * The announcement's unit is the SEGMENT (a run can now hold several bars),
		 * keyed by the same key the reader's expansion uses. Still ONE `<output>` for
		 * the whole list: several bars per run make a live region per bar the
		 * obvious wrong turn, and each new bar simply adds its sentence to the one.
		 */
		const collapsed = collapse.runs.flatMap((run) =>
			run.segments.filter((segment) => segment.collapsed),
		);
		/*
		 * THE WATCHED RUN for the gate below (settle-latch convergence round,
		 * 2026-10-17): the NEWEST run that holds the latch's row id - the exact
		 * run the model spends `watched` on (`planRun`'s `anchored`), and therefore
		 * the only run whose `internal.unsettled` stops reading the raw flag across
		 * a liveness dip. Run-level, never segment-level: the model spends
		 * `watched` on the RUN, and the episode segment rarely holds the id the run
		 * was named by (the latch writes the run's leading row), so a containment
		 * test over `segment.segmentIds` would miss precisely the segments this
		 * exists for.
		 */
		const watchedRunId = collapseInputs.watchedRunId ?? null;
		const newestRun = collapse.runs.at(-1);
		const watchedRun =
			watchedRunId !== null &&
			newestRun !== undefined &&
			newestRun.recordIds.includes(watchedRunId)
				? newestRun
				: null;
		const watchedSegments = new Set(watchedRun?.segments ?? []);
		/*
		 * THE FIRST-COMMIT ROW BUDGET IS NOT A PASS (perf/switch-row-budget). The
		 * click commit's capped window can present a bar that the released window
		 * completes, so initialising on it would record a partial plan and make the
		 * released commit read as a settle. Wait for the released pass: that is the
		 * load's own first pass and initialises silently, as an unbudgeted mount
		 * does.
		 */
		if (switchFirstPaintPending) return;
		/*
		 * A LIVE internal episode is PRESENTATION, NOT A SETTLE. It compacted because
		 * the turn is still thinking, so announcing it now would speak a transition
		 * the reader did not experience (PR-4: nothing is announced while the cycle
		 * runs) - and it would burn the segment's key, so the settle that actually
		 * ends the cycle could not announce once when it lands. So a live episode is
		 * invisible to BOTH halves of the bookkeeping: it never enters `appeared`,
		 * and its key is not remembered as announced. When the turn settles the same
		 * key becomes a genuine settle, appears once, and says its one sentence.
		 */
		/*
		 * THE QUIET HALF IS ANCHORED FOR THE WATCHED RUN (settle-latch convergence
		 * round, 2026-10-17). `internal.live` is not the silencer - its tail-position
		 * condition (`span.to === records.length - 1`) reads false the moment a
		 * streaming answer appends after the episode, which is exactly when the turn
		 * is still thinking and PR-4 #1 requires silence. The pane's flag beside the
		 * episode's own settledness is not enough either: a liveness dip reads
		 * not-live for a beat, so an episode still being written passed as settled -
		 * the sentence spoke at the dip, the key was recorded, and the real settle
		 * went silent. For the watched run the pane half therefore anchors like
		 * everything else in `planRun` (`live || watched`): silence holds while
		 * `internal.unsettled` does, and only a landed close (which flips it) lets
		 * the ONE sentence land. For every other run the pane half is the raw flag
		 * and the predicate is the shipped one - `unsettled` can only be true while
		 * the pane is live there, so unwatched timing is unchanged.
		 *
		 * ONLY THE UNSETTLED EPISODE IS SILENCED (reviewer F2). Membership alone
		 * (`internal != null`) also silenced every SETTLED history episode during a
		 * live pass, so none was recorded in `previous.keys` and the first settle
		 * announced them all again.
		 */
		const announced = (segment: SegmentPlan) =>
			segment.collapsed &&
			!segment.active &&
			!(
				(collapseInputs.live || watchedSegments.has(segment)) &&
				segment.internal?.unsettled === true
			);
		const rowIds = planRowIds(collapse.runs);
		const previous =
			announcedPlan.current?.viewEpoch === transcript.viewEpoch
				? announcedPlan.current
				: null;
		const segments = collapse.runs.flatMap((run) => run.segments);
		const identities = segments.map((segment) => ({
			key: segment.key,
			segmentIds: segment.segmentIds,
			eligible: segment.internal != null,
		}));
		/*
		 * ANNOUNCEMENT OWNERSHIP IS NOT EXPANSION OWNERSHIP (R3). A CLOSED,
		 * already-announced appendable qg episode gains a visible seg anchor when
		 * an answer arrives. Expansion retains only OPEN keys, so it cannot certify
		 * this history transition. Reuse its bounded overlap proof separately here:
		 * <=4096 prior IDs / <=128 remembered qg identities, complete current overlap,
		 * pinned-row exclusion and the same split/merge/reorder/head-loss/collision
		 * refusals. Canonical records certify current uniqueness ONLY, not topology.
		 * Alias the announcement bookkeeping, never the CLOSED rendered key. A live
		 * unannounced episode has no known key and cannot consume its future sentence;
		 * history already announced stays known even if the pane becomes live again.
		 */
		const retained =
			previous === null
				? identities
				: retainInternalEpisodeKeys(previous.identity, identities, {
						currentIdsUnique: true,
						outsideCurrentIds: rowIds,
					}).episodes;
		const knownKeys = new Set(previous?.keys ?? []);
		for (let i = 0; i < segments.length; i += 1) {
			if (previous?.keys.has(retained[i].key)) knownKeys.add(segments[i].key);
		}
		const remember = () => {
			for (const segment of collapsed.filter(announced))
				knownKeys.add(segment.key);
			return {
				keys: knownKeys,
				rowIds,
				viewEpoch: transcript.viewEpoch,
				// Retain the proved old qg identity in this metadata only. The rendered
				// bounded span keeps its seg:<visible-anchor> key and its reader state.
				identity: captureInternalEpisodeIdentity(
					retained,
					knownKeys,
					null,
					rowIds,
				),
			};
		};
		if (previous === null) {
			/*
			 * The first pass that has RUNS initialises without announcing: its
			 * bars are what the conversation loaded with, not a settle. A pass
			 * with no runs at all - a held or empty pane - leaves the
			 * initialisation for the first pass that paints rows.
			 */
			if (collapse.runs.length > 0) {
				announcedPlan.current = remember();
			}
			return;
		}
		const appeared = collapsed.filter(
			(segment) =>
				announced(segment) &&
				!knownKeys.has(segment.key) &&
				segment.segmentIds.some((id) => previous.rowIds.has(id)),
		);
		announcedPlan.current = remember();
		if (appeared.length === 0) return;
		setCondenseAnnouncement(appeared.map(condenseSentence).join(" "));
	}, [collapse, collapseInputs, transcript.viewEpoch, switchFirstPaintPending]);

	/*
	 * THE LIST, RE-EXPRESSED AS ENTRIES. Every group renders exactly as today,
	 * with one exception: a collapsed SEGMENT's hidden groups move INSIDE its bar
	 * (so they are merely unmounted while collapsed - the fold's own contract)
	 * and the bar takes the slot and gap of the segment's FIRST hidden group.
	 * Pinned rows, the elected answer and the trailing statements keep their
	 * places, so a collapse never reorders a visible row.
	 *
	 * THE WALK CONSUMES GROUPS STRICTLY IN ORDER, which is why a pinned row between
	 * two hidden spans can no longer land after a bar that precedes it: each span
	 * pushes its own bar the moment its first group is reached, and the pinned row
	 * is pushed where the walk finds it. Sorting afterwards could not express that
	 * (the two orders differ per expansion state); the partition is what fixes it.
	 */
	/*
	 * KEYED ON `visible`, DELIBERATELY, unlike the feet (UI perf audit P4; PR-6).
	 * An entry holds the GROUPS it renders, and a group holds the rows - so the
	 * answer's new text has to travel through this memo to reach the DOM. The
	 * plan it consumes is stable across a text token; the entries are not, and
	 * a signature key here would freeze the transcript's text. Its count is
	 * reported, not moved.
	 */
	const prevChatEntriesRef = useRef<{
		visible: Row[];
		rowGroups: SectionGroup[];
		collapse: typeof collapse;
		askLayout: typeof askLayout;
		stale: boolean;
		hide: boolean;
		entries: ChatEntry[];
		groupEntryById: Map<string, number>;
	} | null>(null);
	const foldedEntries = useMemo<ChatEntry[]>(() => {
		dbgChatEntriesRebuilds.count += 1;
		const prev = prevChatEntriesRef.current;
		// Fast path: when only top-level assistant prose changed (e.g. a streaming
		// token flush), clone only the outer array and patch the mutated indices so
		// every unchanged ChatEntry keeps its object identity for downstream memos.
		if (
			prev !== null &&
			prev.collapse === collapse &&
			prev.askLayout === askLayout &&
			prev.stale === stale &&
			prev.hide === hide &&
			prev.visible.length === visible.length &&
			prev.rowGroups.length === rowGroups.length
		) {
			const changedGroupIndices: number[] = [];
			let canPatch = true;
			for (let i = 0; i < rowGroups.length; i += 1) {
				if (prev.rowGroups[i] === rowGroups[i]) continue;
				if (
					!isPureAssistantProseDelta(prev.rowGroups[i].row, rowGroups[i].row)
				) {
					canPatch = false;
					break;
				}
				const entryIdx = prev.groupEntryById.get(rowGroups[i].row.record.id);
				if (
					entryIdx === undefined ||
					prev.entries[entryIdx]?.kind !== "group"
				) {
					canPatch = false;
					break;
				}
				changedGroupIndices.push(i);
			}
			if (canPatch) {
				if (changedGroupIndices.length === 0) {
					prevChatEntriesRef.current = { ...prev, visible, rowGroups };
					return prev.entries;
				}
				const patched = prev.entries.slice();
				for (const i of changedGroupIndices) {
					const nextGroup = rowGroups[i];
					const entryIdx = prev.groupEntryById.get(nextGroup.row.record.id);
					if (entryIdx === undefined) continue;
					const existing = patched[entryIdx] as GroupEntry;
					patched[entryIdx] = { ...existing, group: nextGroup };
				}
				prevChatEntriesRef.current = {
					...prev,
					visible,
					rowGroups,
					entries: patched,
				};
				return patched;
			}
		}

		const indexOf = new Map<string, number>();
		visible.forEach((row, index) => indexOf.set(row.record.id, index));

		// A receipt remains at its journal position until its request is in the
		// painted window. Paging back then gives it the request's slot, not a
		// second copy (nor a disappearing card on a tail-only read).
		const hiddenReceipts = new Set<string>();
		// While painting stale cached rows, hold tail-fallback asks whose tool row
		// is not in the cached transcript yet so newly arrived fleet asks do not
		// flash at the bottom tail on Frame 1 and teleport mid-transcript when the
		// live snapshot lands (header/status bar/drawer still show them).
		if (!stale) {
			for (const card of askLayout.fallback) {
				if ("record" in card) hiddenReceipts.add(card.record.id);
			}
		}
		for (const [anchorId, cards] of askLayout.after) {
			const anchorVisible = indexOf.has(anchorId);
			for (const card of cards) {
				// Durable local `ask_response` rows stay painted at their journal slot
				// when their request is scrolled above the DOM window; bare `ask_relay`
				// settlement notes are internal telemetry superseded by the mounted or
				// off-window relay card anchored at `anchorId` in `shownRecords`.
				if (anchorVisible && "record" in card)
					hiddenReceipts.add(card.record.id);
				if (card.suppressedNoteId && card.suppressedNoteId !== anchorId)
					hiddenReceipts.add(card.suppressedNoteId);
			}
		}
		const entries: ChatEntry[] = [];
		let next = 0;
		for (const plan of collapse.runs) {
			/*
			 * Runs and groups both partition `visible`, so this walk consumes each
			 * group exactly once, in order.
			 */
			const groups: SectionGroup[] = [];
			while (next < rowGroups.length) {
				const group = rowGroups[next];
				const start = indexOf.get(group.row.record.id);
				if (start === undefined || start > plan.run.endIndex) break;
				next += 1;
				// The projected slot owns this receipt's journal id. Leave the run
				// and its fold inputs alone; only the painted copy moves.
				if (!hiddenReceipts.has(group.row.record.id)) groups.push(group);
			}
			if (!plan.collapses) {
				for (const group of groups) {
					entries.push({
						kind: "group",
						group,
						suppressClosingLine: false,
					});
				}
				continue;
			}
			/* Which segment (index) each hidden row belongs to. */
			const segmentOf = new Map<string, number>();
			plan.segments.forEach((segment, index) => {
				for (const id of segment.segmentIds) segmentOf.set(id, index);
			});
			// The fold model's historical `stampTs` marks a sole pre-answer bar
			// that already summarizes the whole turn. Only the duplicate caption
			// stands down; message clocks are elected separately.
			const footWithheld = plan.segments.some(
				(segment) => segment.collapsed && segment.stampTs !== null,
			);
			const children = new Map<number, SectionGroup[]>();
			const droppedSegments = new Set<number>();
			let afterBar = false;
			for (const group of groups) {
				const index = segmentOf.get(group.row.record.id);
				const segment = index === undefined ? null : plan.segments[index];
				if (
					segment !== null &&
					index !== undefined &&
					segment.collapsed &&
					!droppedSegments.has(index)
				) {
					let held = children.get(index);
					if (held === undefined) {
						const needsClean =
							hiddenReceipts.size > 0 &&
							(hiddenReceipts.has(segment.firstId) ||
								segment.segmentIds.some((id) => hiddenReceipts.has(id)) ||
								segment.rows.some((row) => hiddenReceipts.has(row.record.id)));
						const firstPaintedId =
							group.row.record.kind === "collapsed_segment"
								? group.row.record.firstId
								: group.row.record.id;
						const cleanSegment = needsClean
							? trimSegmentRows(segment, hiddenReceipts, hide, firstPaintedId)
							: segment;
						if (cleanSegment === null) {
							droppedSegments.add(index);
							entries.push({
								kind: "group",
								group,
								suppressClosingLine: false,
								afterBar,
							});
							continue;
						}
						held = [];
						children.set(index, held);
						/* The bar sits where the segment's first hidden row did. */
						entries.push({
							kind: "bar",
							segment: cleanSegment,
							runIds: plan.recordIds,
							children: held,
							images:
								cleanSegment.condensedMedia &&
								cleanSegment.condensedMedia.length > 0
									? [...cleanSegment.condensedMedia]
									: foldImages(cleanSegment.rows),
						});
						afterBar = true;
					}
					held.push(group);
					continue;
				}
				entries.push({
					kind: "group",
					group,
					suppressClosingLine: footWithheld && segment === null,
					afterBar,
					supplementRun:
						group.row.record.kind === "supplement" ? plan : undefined,
				});
			}
		}
		const rememberEntries = (result: ChatEntry[]): ChatEntry[] => {
			const groupEntryById = new Map<string, number>();
			for (let i = 0; i < result.length; i += 1) {
				const entry = result[i];
				if (entry.kind === "group") {
					groupEntryById.set(entry.group.row.record.id, i);
				}
			}
			prevChatEntriesRef.current = {
				visible,
				rowGroups,
				collapse,
				askLayout,
				stale,
				hide,
				entries: result,
				groupEntryById,
			};
			return result;
		};
		if (!askLayout.after.size && (stale || !askLayout.fallback.length))
			return rememberEntries(entries);
		const inline: ChatEntry[] = [];
		for (const entry of entries) {
			// The projected card terminates its anchor's span. Mount it once as a
			// sibling, so opening the next bar cannot put its work above this card.
			const anchor =
				entry.kind === "bar"
					? entry.children.at(-1)
					: entry.kind === "group"
						? entry.group
						: undefined;
			const anchorId = anchor?.row.record.id;
			const cards =
				anchorId === undefined ? undefined : askLayout.after.get(anchorId);
			// Only the adjacent card can take the trace's slot. Keep a singleton
			// partial bar intact (its controls still disclose unloaded earlier work),
			// while a multi-child bar keeps its remaining children and partial state.
			const firstCard = cards?.[0];
			const replacement =
				firstCard?.replacesRequestId !== undefined &&
				firstCard.replacesRequestId === anchorId &&
				(entry.kind === "group" ||
					(entry.kind === "bar" &&
						(entry.children.length > 1 || !entry.segment.facts.partial)))
					? firstCard
					: undefined;
			if (!replacement) inline.push(entry);
			else if (
				entry.kind === "bar" &&
				entry.children.length > 1 &&
				anchorId !== undefined
			) {
				// The Ask card now owns the trailing request/note's id and action. Keep
				// the disclosure key and whole-run totals; trim the replaced row from
				// children, segmentIds, intents, and action counts.
				const remainingChildren = entry.children.slice(0, -1);
				const trimmed = trimSegmentReplacedRow(entry.segment, anchorId, hide);
				if (trimmed) {
					inline.push({
						...entry,
						children: remainingChildren,
						segment: trimmed,
					});
				} else {
					for (const child of remainingChildren) {
						inline.push({
							kind: "group",
							group: child,
							suppressClosingLine: false,
						});
					}
				}
			}
			for (const card of cards ?? []) {
				inline.push({
					kind: "ask",
					card,
					requestId: card === replacement ? anchorId : undefined,
				});
			}
		}
		if (!stale) {
			for (const [anchorId, cards] of askLayout.after) {
				if (indexOf.has(anchorId)) continue;
				// Only an open Ask still needs a door when its request is above the
				// view. Already-settled receipts scrolled above the window must stay
				// above instead of piling up at the bottom.
				for (const card of cards) {
					if ("ask" in card && !card.ask.receipt)
						inline.push({ kind: "ask", card, fallback: true });
				}
			}
			for (const card of askLayout.fallback)
				inline.push({ kind: "ask", card, fallback: true });
		}
		return rememberEntries(inline);
	}, [visible, rowGroups, collapse, askLayout, stale, hide]);

	type ChatEntryOf = (typeof foldedEntries)[number];
	// Only a bar the renderer paints can take over, and the newest one wins.
	let activityIndex = -1;
	if (!working || ACTIVE_BAR_CLAIMED_ACTIVITIES.has(working.activity.kind)) {
		for (let i = foldedEntries.length - 1; i >= 0; i -= 1) {
			const entry = foldedEntries[i];
			if (entry.kind === "bar" && entry.segment.active) {
				activityIndex = i;
				break;
			}
		}
	}
	const loadTodoSpan = useCallback(
		(span: TodoSpan) => {
			requestSpanExpand(
				span.firstId,
				span.spanStartId,
				span.spanEndId,
				span.continuationAfterId,
				span.continuationAfterId ? "more" : "retry",
			);
		},
		[requestSpanExpand],
	);
	const todos = useInlineTodos({
		records: shownRecords,
		motionReady: motionFeedReady,
		wire: frontend?.todos,
		proseOnly: rowsArePureAssistantDelta,
		live: paneActiveTurn && !stopping && !starting,
		session: `${foldKey}:${transcript.viewEpoch}`,
		onPress: rememberTodoPress,
		onHostMove: remeasureTodoHost,
		loadSpan: onExpandSpan ? loadTodoSpan : undefined,
		spanStatus,
	});
	// Decorate the existing measured slot. The live list follows the working
	// line; a receipt stays with its last plan mutation. Neither
	// changes record order, work counts, nor the audit behind the disclosure.
	const chatEntries = useMemo(() => {
		if (!todos.current && !todos.receipts.size) return foldedEntries;
		return foldedEntries.map((entry, index) => {
			if (entry.kind === "ask") return entry;
			const anchor =
				entry.kind === "bar"
					? entry.segment.segmentIds.find((id) => todos.receipts.has(id))
					: entry.group.row.record.id;
			const view =
				index === activityIndex && todos.current
					? todos.current
					: anchor && todos.receipts.get(anchor);
			return view ? { ...entry, todos: view } : entry;
		});
	}, [activityIndex, foldedEntries, todos]);
	const activityBar = chatEntries[activityIndex];
	const tailEntry = chatEntries.at(-1);
	const footWorking = activityBar ? null : working;
	// The foot slot's outer box depends ONLY on the tail row's configuration
	// (user turn gap vs item gap), never on `working`, `footWorking`, `stale` or
	// `showStaleCaption`. Deriving slot height from activity ownership made the
	// reserved row oscillate between net-zero (`-mb-4 h-4`) and 44px outer flow
	// on activity-bar dips during a single revalidation episode.
	const footGap =
		tailEntry?.kind === "group" && tailEntry.group.row.record.kind === "user"
			? "turn"
			: "item";

	// A bar stands for all its hidden rows, including the one that owns a mark.
	const entrySlotRows = (entry: ChatEntryOf): Row[] =>
		entry.kind === "bar"
			? entry.children.map((child) => child.row)
			: entry.kind === "group"
				? [entry.group.row]
				: [];
	const entryCarriesTurnHead = (
		entry: ChatEntryOf,
		heads: ReadonlySet<string>,
	) =>
		entry.kind === "ask"
			? entry.requestId !== undefined && heads.has(entry.requestId)
			: slotCarriesTurnHead(entrySlotRows(entry), heads);
	const viewStateStore = viewState.current.store;
	const viewStateVersion = viewStateStore.version;
	type EntryFact = {
		key: string;
		firstId: string;
		summaryId?: string;
		ids: readonly string[];
		gap: keyof typeof GAP_PX;
		type: string;
		text: string;
		firstRecord: object | null;
		renderSignature: string;
		marksHead: boolean;
		markHeight: number;
		open: boolean;
		omitted: boolean;
		userExpanded: boolean;
		media: boolean;
		active: boolean;
		unsafe: boolean;
		representation: "inline" | "turn";
		candidate: boolean;
		boundary: boolean;
	};
	const prevEntryFactsRef = useRef<{
		chatEntries: readonly ChatEntry[];
		openRuns: typeof openRuns;
		hasMark: boolean;
		turnHeads: ReadonlySet<string>;
		markHeight: number;
		responseStamps: ReadonlyMap<string, ResponseStamp>;
		viewStateStore: typeof viewStateStore;
		viewStateVersion: number;
		facts: EntryFact[];
	} | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `viewStateVersion` tracks mutations inside `viewStateStore`; the row/slot helpers are pure over `chatEntries` and `turnHeads`.
	const entryFacts = useMemo<EntryFact[]>(() => {
		const buildFact = (entry: ChatEntry, index: number): EntryFact => {
			if (entry.kind === "ask") {
				const { card } = entry;
				const record = "record" in card ? card.record : null;
				const content =
					"ask" in card ? (card.ask.receipt ?? card.ask) : card.record;
				return {
					key: card.key,
					firstId: card.key,
					ids: Array.from(
						new Set(
							[entry.requestId, record?.id, card.suppressedNoteId].filter(
								(id): id is string => id !== undefined,
							),
						),
					),
					gap: "item",
					type: "ask_response",
					text: inlineAskQuestions(
						"ask" in card ? card.ask.receipt : card.record,
						"ask" in card ? card.ask.questions : undefined,
					)
						.map(({ question }) => question)
						.join("\n"),
					firstRecord: null,
					renderSignature: String(entryRecordRevision(content)),
					marksHead: hasMark && entryCarriesTurnHead(entry, turnHeads),
					markHeight,
					open: false,
					omitted: false,
					userExpanded: false,
					media: false,
					active: false,
					unsafe: true,
					representation: "inline",
					candidate: false,
					boundary: false,
				};
			}
			const group = entry.kind === "group" ? entry.group : null;
			const entryRows = entrySlotRows(entry);
			const first = entryRows[0];
			const key =
				entry.kind === "bar"
					? `turn-summary:${entry.segment.key}`
					: first.record.id;
			const ids =
				entry.kind === "bar"
					? entry.segment.segmentIds
					: entryRows.map((row) => row.record.id);
			// A leading bar can start halfway through a run. Its first hidden
			// row's gap belongs to a predecessor outside the history window;
			// widening that same bar must not change the transcript's origin.
			const baseGap =
				entry.kind === "bar"
					? index === 0
						? "first"
						: entry.segment.gap
					: entry.afterBar && first.gap === "trace"
						? "item"
						: first.gap;
			// Compact adjacent disclosures without changing the rhythm around a
			// message or widening a pair that already has trace-tier spacing.
			const gap =
				entry.kind === "bar" &&
				chatEntries[index - 1]?.kind === "bar" &&
				GAP_PX[baseGap] > GAP_PX.consecutiveBar
					? "consecutiveBar"
					: baseGap;
			const omitted =
				group !== null &&
				group.row.record.kind === "tool" &&
				isQuietTurnCall(group.row.record);
			const media =
				entry.kind === "bar"
					? entry.images.length > 0
					: "images" in first.record && Boolean(first.record.images?.length);
			const open =
				entry.kind === "bar"
					? openRuns.has(entry.segment.key) || entry.segment.focusHeld === true
					: false;
			const active =
				entry.kind === "bar"
					? entry.segment.active
					: entryRows.some(({ record }) =>
							record.kind === "assistant"
								? record.streaming
								: record.kind === "tool" && record.phase !== "done",
						);
			const unsafe =
				!omitted &&
				(media ||
					entry.todos?.open === true ||
					entry.todos?.live === true ||
					(entry.kind === "bar"
						? open
						: entryRows.some(({ record }) =>
								recordHasStatefulLocalState(record),
							)));
			const type = entry.kind === "bar" ? "turn" : first.record.kind;
			const text =
				entry.kind === "bar"
					? (entry.segment.facts.intents[0] ?? entry.segment.facts.title ?? "")
					: entryRows.length === 1
						? "text" in first.record
							? paintedTextOf(first.record)
							: ""
						: entryRows
								.map(({ record }) =>
									"text" in record ? paintedTextOf(record) : "",
								)
								.join("\n");
			const marksHead = hasMark && entryCarriesTurnHead(entry, turnHeads);
			const userExpanded =
				first.record.kind === "user" && viewStateStore.read(first.record.id);
			return {
				key,
				marksHead,
				markHeight,
				// Paging older records can alter clock eligibility without a
				// new record object. Never reuse its old measured height then.
				renderSignature: `${entry.todos ? `todos:${entryRecordRevision(entry.todos)}:` : ""}${
					entryRows.length === 1
						? `${entryRecordRevision(first.record)}:${responseStamps.has(first.record.id)}`
						: entryRows
								.map(
									({ record }) =>
										`${entryRecordRevision(record)}:${responseStamps.has(record.id)}`,
								)
								.join(",")
				}`,
				firstId: mountKeyOf(first.record),
				summaryId: entry.kind === "bar" ? entry.segment.firstId : undefined,
				ids,
				gap,
				open,
				omitted,
				type,
				text,
				firstRecord: first.record,
				userExpanded,
				media,
				active,
				unsafe,
				representation: entry.kind === "bar" ? "turn" : "inline",
				candidate:
					group !== null &&
					((first.record.kind === "tool" && !isQuietTurnCall(first.record)) ||
						isInternalReceipt(first.record)),
				boundary: gap === "turn" || gap === "first",
			};
		};
		const prev = prevEntryFactsRef.current;
		let facts: EntryFact[];
		if (
			prev !== null &&
			prev.openRuns === openRuns &&
			prev.hasMark === hasMark &&
			prev.turnHeads === turnHeads &&
			prev.markHeight === markHeight &&
			prev.responseStamps === responseStamps &&
			prev.viewStateStore === viewStateStore &&
			prev.viewStateVersion === viewStateVersion &&
			prev.chatEntries.length === chatEntries.length
		) {
			let patched: EntryFact[] | null = null;
			for (let i = 0; i < chatEntries.length; i += 1) {
				const entry = chatEntries[i];
				if (
					prev.chatEntries[i] === entry &&
					(entry.kind !== "bar" ||
						prev.chatEntries[i - 1]?.kind === chatEntries[i - 1]?.kind)
				) {
					continue;
				}
				if (patched === null) patched = prev.facts.slice();
				patched[i] = buildFact(entry, i);
			}
			facts = patched ?? prev.facts;
		} else {
			facts = chatEntries.map(buildFact);
		}
		prevEntryFactsRef.current = {
			chatEntries,
			openRuns,
			hasMark,
			turnHeads,
			markHeight,
			responseStamps,
			viewStateStore,
			viewStateVersion,
			facts,
		};
		return facts;
	}, [
		chatEntries,
		openRuns,
		hasMark,
		turnHeads,
		markHeight,
		responseStamps,
		viewStateStore,
		viewStateVersion,
	]);
	const prevSlotsRef = useRef<{
		entryFacts: readonly EntryFact[];
		slots: ReturnType<typeof candidateSlots>;
	} | null>(null);
	const slots = useMemo(() => {
		const prev = prevSlotsRef.current;
		if (prev !== null && prev.entryFacts.length === entryFacts.length) {
			let topologyChanged = false;
			for (let i = 0; i < entryFacts.length; i += 1) {
				const a = prev.entryFacts[i];
				const b = entryFacts[i];
				if (a === b) continue;
				if (
					a.firstId !== b.firstId ||
					a.candidate !== b.candidate ||
					a.boundary !== b.boundary ||
					a.representation !== b.representation
				) {
					topologyChanged = true;
					break;
				}
			}
			if (!topologyChanged) {
				prevSlotsRef.current = { entryFacts, slots: prev.slots };
				return prev.slots;
			}
		}
		const next = candidateSlots(
			entryFacts.map((fact) => ({
				key: fact.key,
				firstId: fact.firstId,
				candidate: fact.candidate,
				boundary: fact.boundary,
				representation:
					fact.representation === "inline" ? "inline" : "aggregate",
			})),
		);
		prevSlotsRef.current = { entryFacts, slots: next };
		return next;
	}, [entryFacts]);
	// Short transcripts with huge markdown bodies (e.g. 15 multi-KB code answers)
	// still benefit from DOM windowing; exit early once past the char threshold.
	let largeContentWindow = false;
	if (
		domWindowRequested &&
		!domWindowForced &&
		slots.length > TRANSCRIPT_DOM_WINDOW_LARGE_MIN_SLOTS &&
		slots.length <= TRANSCRIPT_DOM_WINDOW_MIN_SLOTS
	) {
		let totalChars = 0;
		for (let i = 0; i < entryFacts.length; i += 1) {
			totalChars += entryFacts[i].text.length;
			if (totalChars > TRANSCRIPT_DOM_WINDOW_LARGE_CHARS) {
				largeContentWindow = true;
				break;
			}
		}
	}
	const domWindowActive =
		domWindowRequested &&
		(domWindowForced ||
			slots.length > TRANSCRIPT_DOM_WINDOW_MIN_SLOTS ||
			largeContentWindow);
	const prevDescriptorsRef = useRef<{
		slots: typeof slots;
		entryFacts: readonly EntryFact[];
		isSmallView: boolean;
		domWindowActive: boolean;
		containerWidth: number;
		descriptors: EntryDescriptor[];
	} | null>(null);
	const descriptors: EntryDescriptor[] = useMemo(() => {
		const containerWidth = containerWidthRef.current;
		const buildDescriptor = (slot: (typeof slots)[number]): EntryDescriptor => {
			const facts =
				slot.indices.length === 1
					? [entryFacts[slot.indices[0]]]
					: slot.indices.map((index) => entryFacts[index]);
			const first = facts[0];
			// Gate `estimateBucket` and `estimateEntryHeight` on `domWindowActive` so
			// short conversations (<= 40 slots) pay zero character scans.
			const bucket =
				domWindowActive && first.firstRecord !== null
					? estimateBucket(first.firstRecord, first.text)
					: 0;
			// An Ask slot takes over the request's mark. Its cold estimate and
			// learned samples must not borrow the height of a bare card.
			const askMark =
				first.type === "ask_response" && first.marksHead ? first.markHeight : 0;
			// Only plain collapsed prompts have a known body limit. Attachments
			// live outside the clamp; expanded turns retain their natural height.
			const bodyClamp =
				first.type === "user" && !first.userExpanded && !first.unsafe
					? USER_TURN_CLAMP_PX
					: undefined;
			return {
				key: slot.key,
				recordIds:
					facts.length === 1 ? first.ids : facts.flatMap((fact) => fact.ids),
				signature: entrySlotSignature(facts, isSmallView),
				// Estimates are fixed for each entry regime; actual mounted boxes replace
				// them before paint. They are not an asserted native measurement.
				estimate: !domWindowActive
					? 0
					: facts.reduce(
							(sum, fact) =>
								sum +
								(fact.omitted
									? 0
									: estimateEntryHeight(
											fact.type,
											fact.text,
											GAP_PX[fact.gap],
											containerWidth,
											bodyClamp,
										) + (fact.marksHead ? fact.markHeight : 0)),
							0,
						),
				estimateKind: `${first.type}:${bucket}:${first.open}:${first.userExpanded}${askMark ? `:mark-${askMark}` : ""}`,
				estimateMarkHeight: askMark,
				estimateBodyClamp: bodyClamp,
				gapPx: GAP_PX[first.gap],
				estimateType: first.type,
				estimateText: first.text,
				omitted: facts.every((fact) => fact.omitted),
				collapsed: first.representation !== "inline" && !first.open,
				summaryId: first.summaryId,
				active: facts.some((fact) => fact.active),
				unsafe: facts.some((fact) => fact.unsafe),
			};
		};
		const prev = prevDescriptorsRef.current;
		let next: EntryDescriptor[];
		if (
			prev !== null &&
			prev.slots === slots &&
			prev.isSmallView === isSmallView &&
			prev.domWindowActive === domWindowActive &&
			prev.containerWidth === containerWidth
		) {
			let patched: EntryDescriptor[] | null = null;
			for (let i = 0; i < slots.length; i += 1) {
				const indices = slots[i].indices;
				let dirty = false;
				for (let j = 0; j < indices.length; j += 1) {
					const idx = indices[j];
					if (prev.entryFacts[idx] !== entryFacts[idx]) {
						dirty = true;
						break;
					}
				}
				if (!dirty) continue;
				if (patched === null) patched = prev.descriptors.slice();
				patched[i] = buildDescriptor(slots[i]);
			}
			next = patched ?? prev.descriptors;
		} else {
			next = slots.map(buildDescriptor);
		}
		prevDescriptorsRef.current = {
			slots,
			entryFacts,
			isSmallView,
			domWindowActive,
			containerWidth,
			descriptors: next,
		};
		return next;
	}, [slots, entryFacts, isSmallView, domWindowActive]);
	// Track each row's stable mount identity (`mountKey` when promoted from
	// `tool_call_compose`, otherwise `record.id`) in `arrivalLedger` — never
	// raw `tool:compose:0` alongside `mountKey` — so a fresh `compose:0` on a
	// later step/turn with a new monotonic `mountKey` still receives its arrival
	// fade while in-place promotion and durable history merge never replay it.
	// Arrival is a model-tail event, never a history prepend or DOM remount.
	if (
		arrivalLedger.current?.session !== foldKey ||
		arrivalLedger.current?.epoch !== transcript.viewEpoch
	) {
		// A recovery reset must still fence stale reads and reset the layout
		// ledger. But if the opening echo is still first, it hasn't left the
		// screen: preserve just the React mount through promotion, not the epoch
		// used by paging, measurement or subsequent arrivals.
		const previous = arrivalLedger.current;
		const first = rows[0]?.record;
		const keepOpeningRow =
			previous?.session === foldKey &&
			first?.kind === "user" &&
			previous.openingEcho === mountKeyOf(first);
		arrivalLedger.current = {
			session: foldKey,
			stated: foldIdentity.current.session,
			epoch: transcript.viewEpoch,
			rowEpoch: keepOpeningRow ? previous.rowEpoch : transcript.viewEpoch,
			openingEcho: null,
			ids: new Set(rows.map((row) => mountKeyOf(row.record))),
			echoCandidates: transcript.echoCandidates,
			feedReady: motionFeedReady,
			// Only the initial, session-scoped paint may seed geometry. A later
			// clear or switch invalidates it even if the old prop is still present.
			sentPrompt:
				arrivalLedger.current === null
					? (restoredScroll?.sentPrompt ?? null)
					: null,
		};
		slotExtents.current.clear();
		previousSlotPlan.current = {
			entries: [],
			byKey: new Map(),
			byRecordId: new Map(),
			heights: new Map(),
			representations: new Map(),
		};
	} else if (
		arrivalLedger.current.stated === null &&
		foldIdentity.current.session !== null
	) {
		/*
		 * THE ID IS LEARNED UNDER A KEPT KEY (R2-1). The key stays at the null
		 * pane's so a new chat's echo keeps its node (Q1), which means the branch
		 * above no longer re-seeds when a cold-opened conversation's first
		 * snapshot lands - and that snapshot carries the whole history in the
		 * same commit as the id, so on a live turn every history user row would
		 * rise. History is not an arrival: every row this commit brings is
		 * seeded as known. Keep cached rows known too: revisiting an acknowledged
		 * user row as a new, non-local arrival would cancel its restored room.
		 * A new chat's already rising echo keeps its node and its class (latched
		 * at mount); neither the slot plan nor the extents are reset here.
		 */
		arrivalLedger.current = {
			...arrivalLedger.current,
			stated: foldIdentity.current.session,
			ids: new Set(rows.map((row) => mountKeyOf(row.record))),
			echoCandidates: transcript.echoCandidates,
		};
	}
	const ledger = arrivalLedger.current;
	const known = ledger.ids;
	// A held arrival is in `records` but not painted yet: seed its mount key as
	// known so the commit that releases it (proven position) does not replay the
	// arrival rise over a row the reader has already been waiting for.
	if (heldArrivals.size > 0) {
		for (const record of painted.records) {
			if (heldArrivals.has(record.id)) known.add(mountKeyOf(record));
		}
	}
	// Scan backward from the tail without `useMemo`: `known` (`ledger.ids`) and
	// `ledger.feedReady` are mutated in place in `useLayoutEffect`, so memoizing
	// on them would return stale arriving IDs on renders where `rows` is
	// unchanged. The common streaming case (tail row already known) exits in O(1)
	// with `EMPTY_STRING_SET`, keeping downstream memo inputs stable.
	let arriving: ReadonlySet<string> = EMPTY_STRING_SET;
	let sentPrompt = ledger.sentPrompt;
	// Validate even when the snapshot was seeded as known. A prose delta
	// cannot change which user is newest; don't walk a long turn per token.
	if (sentPrompt && !rowsArePureAssistantDelta)
		sentPrompt = retainedSentPrompt(shownRecords, sentPrompt);
	if (rows.length > 0) {
		let lastKnown = rows.length - 1;
		while (lastKnown >= 0 && !known.has(mountKeyOf(rows[lastKnown].record))) {
			lastKnown -= 1;
		}
		if (lastKnown < rows.length - 1) {
			let next: Set<string> | null = null;
			for (let i = lastKnown + 1; i < rows.length; i += 1) {
				const { record } = rows[i];
				if (record.sourcePrecedes || known.has(mountKeyOf(record))) continue;
				// The echo can precede the working line. Never infer a send from
				// liveness, a mounted history row, or another client's message.
				if (record.kind === "user") {
					sentPrompt = record.local && i > 0 ? record.id : null;
				}
				if (
					paneIsLive &&
					((motionFeedReady && ledger.feedReady) ||
						(record.kind === "user" && record.local))
				) {
					if (next === null) next = new Set<string>();
					next.add(record.id);
				}
			}
			if (next !== null) arriving = next;
		}
	}
	// A local press isn't necessarily a new animation: Edit can retract and
	// resend the same id, a busy echo can precede a known process row, and
	// message_start can clear `local` before the first commit. appendPendingUser
	// publishes a fresh list ending in the press id. Seed it with history above
	// and consume the change once, never the mere presence of a cached id.
	const pressed =
		transcript.echoCandidates !== ledger.echoCandidates
			? transcript.echoCandidates?.at(-1)
			: undefined;
	// As for sessions.answer racing the journal, only the newest painted user
	// can own the room. Do not replay motion or change the reader's scroll mode.
	if (
		pressed ||
		(sentAsk && (!rowsArePureAssistantDelta || sentAsk !== ledger.checkedAsk))
	) {
		for (let i = rows.length - 1; i > 0; i--) {
			const { record } = rows[i];
			if (record.kind !== "user") continue;
			if (
				!record.sourcePrecedes &&
				(record.id === pressed ||
					(sentAsk &&
						record.askReply?.askId === sentAsk.askId &&
						(sentAsk.createdAt === undefined ||
							record.ts >= sentAsk.createdAt)))
			)
				sentPrompt = record.id;
			break;
		}
	}
	const domWindow = useTranscriptDomWindow({
		entries: descriptors,
		sentPrompt,
		regionRef: containerRef,
		entriesRef,
		layout: scrollLayout,
		sessionKey: `${foldKey}:${transcript.viewEpoch}`,
		requested: domWindowActive,
		minSlots: largeContentWindow
			? TRANSCRIPT_DOM_WINDOW_LARGE_MIN_SLOTS
			: TRANSCRIPT_DOM_WINDOW_MIN_SLOTS,
		contentPresent: !holdPlaceholder && !collapsed,
		modelReady:
			!stale &&
			!missing &&
			!holdFiltering &&
			!awaitingHydration &&
			hydrationProven,
		startAtTail: restoredScroll?.pinned !== false,
		restoreAnchor:
			restorePending.current?.pinned === false ? restorePending.current : null,
		slotElementsRef,
	});
	mountAdapter.current = domWindow;
	const virtualCueEntryIds = useMemo(() => {
		const map = new Map<string, readonly string[]>();
		for (let i = 0; i < descriptors.length; i += 1) {
			const entry = descriptors[i];
			map.set(entry.key, entry.recordIds);
		}
		return map;
	}, [descriptors]);
	virtualCue.current = {
		order: transcript.index,
		enabled: domWindow.enabled,
		entryIds: virtualCueEntryIds,
		slotElements: slotElementsRef.current,
	};
	const virtualCueHead = descriptors[0]?.recordIds[0];
	// Prune the session-owned view-state map only when record count or session
	// changes, rather than rebuilding a full `new Set(rawRecords)` on every
	// streaming token commit.
	const recordCount = transcript.records.length;
	const viewEpoch = transcript.viewEpoch;
	useEffect(() => {
		void recordCount;
		void viewEpoch;
		viewStateStore.prune(
			new Set(rawRecords.current.map((record) => record.id)),
		);
	}, [recordCount, viewEpoch, viewStateStore]);
	useLayoutEffect(() => {
		// A reconnect may deliver its catch-up tail in the same commit as
		// `status: live`. Seed that commit before allowing another arrival.
		ledger.feedReady = motionFeedReady;
		ledger.sentPrompt = sentPrompt;
		ledger.echoCandidates = transcript.echoCandidates;
		ledger.checkedAsk = sentAsk;
		const first = rows[0]?.record;
		ledger.openingEcho =
			pagingNewSession &&
			first?.kind === "user" &&
			(first.local || first.provisional)
				? first.id
				: null;
		workingLinePainted.current = {
			session: foldKey,
			epoch: transcript.viewEpoch,
			painted: rows.length > 0,
		};
		for (const row of rows) known.add(mountKeyOf(row.record));
		const byKey = new Map<string, EntryDescriptor>();
		const byRecordId = new Map<string, EntryDescriptor>();
		const heights = new Map<string, number>();
		// A new projection invalidates this plan. Read its committed extents:
		// the earlier window effect can measure a wrap without another render.
		void domWindow.prefix;
		const prefix = domWindow.committedPrefix.current;
		const representations = new Map<string, string>();
		for (let index = 0; index < descriptors.length; index += 1) {
			const entry = descriptors[index];
			byKey.set(entry.key, entry);
			for (let j = 0; j < entry.recordIds.length; j += 1) {
				byRecordId.set(entry.recordIds[j], entry);
			}
			const extent = slotExtents.current.get(entry.key);
			heights.set(
				entry.key,
				domWindow.enabled
					? prefix[index + 1] - prefix[index]
					: (extent?.height ?? entry.estimate) + (extent?.gap ?? 0),
			);
			representations.set(
				slots[index].key,
				entryFacts[slots[index].indices[0]].representation,
			);
		}
		previousSlotPlan.current = {
			entries: descriptors,
			byKey,
			byRecordId,
			heights,
			representations,
		};
		for (const key of slotExtents.current.keys())
			if (!byKey.has(key)) slotExtents.current.delete(key);
	}, [
		ledger,
		known,
		sentPrompt,
		transcript.echoCandidates,
		sentAsk,
		pagingNewSession,
		motionFeedReady,
		foldKey,
		transcript.viewEpoch,
		rows,
		descriptors,
		slots,
		entryFacts,
		domWindow.enabled,
		domWindow.prefix,
		domWindow.committedPrefix,
	]);

	/*
	 * Give just the newest local send three quarters of the *inner scrollport*.
	 * A column minimum, not padding: everything from the prompt (including
	 * its attachments) through the foot consumes that space in normal flow.
	 * Once full, the column grows naturally; a short answer keeps its place
	 * on settlement. The pager still owns scrollTop,
	 * yielding to a send/jump flight or a reader's history anchor.
	 *
	 * Measure only the prefix. The percentage resolves against the scroller's
	 * content box, so resizing the dock needs no JS. Entries can reflow above
	 * us (paging, media, folds); observe them, not the column we size. A token
	 * that doesn't change layout costs no read, and growth below the prompt
	 * doesn't change the minimum. Use the slot shell after its leading gap but
	 * outside the animated payload, never a possibly translated bubble.
	 */
	const sendFloorRevision = domWindow.revision;
	useLayoutEffect(() => {
		// A history handoff can insert the previous answer before an unchanged
		// prompt without revising the window's measurement cache.
		void domWindow.promptIndex;
		void sendFloorRevision;
		const column = contentRef.current;
		const entries = entriesRef.current;
		if (!column) return;
		// Replace one prompt's minimum with the next in a single write. Clearing
		// it in cleanup lets the next slot's layout read clamp the scrollport to
		// the short answer, before the send flight restores its original offset.
		if (
			!sentPrompt ||
			missing ||
			holdPlaceholder ||
			holdFiltering ||
			!entries
		) {
			sendFloorPrefix.current = null;
			column.style.minHeight = "";
			return;
		}
		let active = true;
		const sync = () => {
			if (!active) return;
			const slot = previousSlotPlan.current.byRecordId.get(sentPrompt);
			if (!slot) {
				// No longer in the model window (including a retracted echo or a
				// restored `sentPrompt` outside the current window). Only clear and
				// notify the pager when a floor was actually set.
				if (sendFloorPrefix.current === null && column.style.minHeight === "") {
					return;
				}
				sendFloorPrefix.current = null;
				column.style.minHeight = "";
				syncTailLayout();
				return;
			}
			const shell = slotElementsRef.current.get(slot.key)?.firstElementChild;
			// A transiently unavailable shell isn't a retraction. Keep the last
			// minimum until the leased slot can be measured again.
			if (!shell) return;
			const top =
				shell.getBoundingClientRect().top - column.getBoundingClientRect().top;
			const previous = sendFloorPrefix.current;
			// The slot key survives promotion from echo to durable record.
			const samePrompt =
				previous?.column === column && previous.promptKey === slot.key;
			if (
				samePrompt &&
				previous.top === top &&
				previous.appliedMinHeight !== "" &&
				column.style.minHeight === previous.appliedMinHeight
			)
				return;
			const nextMinHeight = `calc(75% + ${top}px)`;
			if (column.style.minHeight !== nextMinHeight) {
				column.style.minHeight = nextMinHeight;
			}
			// Store the CSSOM-serialized read-back (Blink rounds 1/64 px subpixels
			// like `132.328125` -> `132.328px` and normalizes negative offsets
			// `calc(75% + -10px)` -> `calc(75% - 10px)`) so unchanged deliveries
			// short-circuit with zero redundant writes while still repairing if
			// external code cleared or altered `minHeight`.
			sendFloorPrefix.current = {
				column,
				promptKey: slot.key,
				top,
				appliedMinHeight: column.style.minHeight,
			};
			// The pager may already have followed the natural height. A column
			// resize caused inside entries delivery can land a frame later: let
			// the current owner use the new extent in this very pass instead.
			syncTailLayout(samePrompt ? top - previous.top : 0);
		};
		sync();
		/*
		 * SYNCHRONOUSLY, IN THE DELIVERY THAT SAW THE CHANGE (operator report
		 * 2026-12-30, form 1: "the whole conversation shifts position for one
		 * frame, then returns"). #2804 deferred this callback to requestAnimationFrame,
		 * leaving the floor stale for one painted frame whenever rows above the
		 * sent prompt grew without a domWindow revision.
		 *
		 * Keep the observer connected instead of disconnecting and calling
		 * `observe()` from `queueMicrotask`: a microtask runs BEFORE Chromium exits
		 * the current frame's ResizeObserver pass, so re-calling `observe()` creates
		 * a fresh `(-1, -1)` observation at `depth <= activeDepth`, guaranteeing
		 * `ResizeObserver loop completed with undelivered notifications.` and a
		 * next-frame redelivery (which combined with the unconditional `!slot`
		 * return caused a 120 Hz infinite loop). `entries` (`flex shrink-0 flex-col`)
		 * and `startSlotRef` do not resize when `column.style.minHeight` changes,
		 * and `sync()` is strictly idempotent when `top` or absence is unchanged.
		 */
		const observer = new ResizeObserver(sync);
		observer.observe(entries);
		if (startSlotRef.current) observer.observe(startSlotRef.current);
		return () => {
			// Even a same-revision delivery from a previous pane is obsolete.
			active = false;
			observer.disconnect();
		};
	}, [
		sentPrompt,
		missing,
		holdPlaceholder,
		holdFiltering,
		sendFloorRevision,
		domWindow.promptIndex,
		syncTailLayout,
	]);
	// Measure the saved anchor only after the send floor above is in place: it
	// changes the extent the restore's own clamp and tail fallback read.
	// A traced switch mount schedules it at the next frame's start instead of
	// inside the switch commit's task: the rAF callback runs before that frame's
	// layout/paint, so the first frame with rows still paints at the saved place,
	// and the click task no longer forces a layout of the rows it just wrote.
	const restoreRan = useRef(false);
	useLayoutEffect(() => {
		if (restoreRan.current) {
			restoreReader();
			return;
		}
		if (
			switchMount.current !== true ||
			typeof requestAnimationFrame !== "function"
		) {
			restoreRan.current = true;
			restoreReader();
			return;
		}
		const id = requestAnimationFrame(() => {
			restoreRan.current = true;
			restoreReader();
		});
		return () => {
			if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
		};
	});

	const openBarRef = useRef(openBar);
	openBarRef.current = openBar;
	const requestSpanExpandRef = useRef(requestSpanExpand);
	requestSpanExpandRef.current = requestSpanExpand;
	const barSpansByKeyRef = useRef(
		new Map<string, readonly NonNullable<SegmentPlan["collapsedSpan"]>[]>(),
	);
	const barOpenHandlersRef = useRef(new Map<string, (next: boolean) => void>());
	const barRetryHandlersRef = useRef(new Map<string, () => void>());
	const barLoadMoreHandlersRef = useRef(new Map<string, () => void>());
	const getBarOpenHandler = (
		key: string,
		firstId: string,
		barSpans: readonly NonNullable<SegmentPlan["collapsedSpan"]>[],
	) => {
		const cacheKey = `${key}\u0000${firstId}`;
		if (barSpans.length > 0) {
			if (barSpansByKeyRef.current.size > 1024) {
				barSpansByKeyRef.current.clear();
			}
			barSpansByKeyRef.current.set(cacheKey, barSpans);
		} else {
			barSpansByKeyRef.current.delete(cacheKey);
		}
		let handler = barOpenHandlersRef.current.get(cacheKey);
		if (!handler) {
			if (barOpenHandlersRef.current.size > 256) {
				barOpenHandlersRef.current.clear();
			}
			handler = (next: boolean) =>
				openBarRef.current(
					key,
					firstId,
					next,
					barSpansByKeyRef.current.get(cacheKey) ?? [],
				);
			barOpenHandlersRef.current.set(cacheKey, handler);
		}
		return handler;
	};
	const getBarRetryHandler = (key: string, firstId: string) => {
		const cacheKey = `${key}\u0000${firstId}`;
		let handler = barRetryHandlersRef.current.get(cacheKey);
		if (!handler) {
			if (barRetryHandlersRef.current.size > 256) {
				barRetryHandlersRef.current.clear();
			}
			handler = () => {
				const spans = barSpansByKeyRef.current.get(cacheKey) ?? [];
				const erroredSpans = spans.filter(
					(span) => spanStatusRef.current[span.spanStartId] === "error",
				);
				const targets = erroredSpans.length > 0 ? erroredSpans : spans;
				for (const span of targets) {
					requestSpanExpandRef.current(
						firstId,
						span.spanStartId,
						span.spanEndId,
						span.continuationAfterId,
						"retry",
					);
				}
			};
			barRetryHandlersRef.current.set(cacheKey, handler);
		}
		return handler;
	};
	const getBarLoadMoreHandler = (key: string, firstId: string) => {
		const cacheKey = `${key}\u0000${firstId}`;
		let handler = barLoadMoreHandlersRef.current.get(cacheKey);
		if (!handler) {
			if (barLoadMoreHandlersRef.current.size > 256) {
				barLoadMoreHandlersRef.current.clear();
			}
			handler = () => {
				const spans = barSpansByKeyRef.current.get(cacheKey) ?? [];
				const continuationSpan = spans.find(
					(span) => span.continuationAfterId !== undefined,
				);
				if (!continuationSpan?.continuationAfterId) return;
				requestSpanExpandRef.current(
					firstId,
					continuationSpan.spanStartId,
					continuationSpan.spanEndId,
					continuationSpan.continuationAfterId,
					"more",
				);
			};
			barLoadMoreHandlersRef.current.set(cacheKey, handler);
		}
		return handler;
	};

	const renderGroup = (
		group: SectionGroup,
		suppressClosingLine: boolean,
		supplementCondensed = false,
		opensTurn = false,

		wakeRhythm = false,
		todos?: InlineTodos,
	) =>
		group.row.record.kind === "collapsed_segment" ? null : (
			<TranscriptRow
				todos={todos}
				sessionCwd={frontend?.cwd}
				approvalEpoch={frontend?.epoch ?? null}
				key={mountKeyOf(group.row.record)}
				row={group.row}
				restoreClamp={restoreClampId === group.row.record.id}
				enter={arriving.has(group.row.record.id)}
				openingEcho={
					pagingNewSession && transcript.openingSendId === group.row.record.id
				}
				animateStream={
					group.row.record.kind === "assistant" &&
					group.row.record.streaming &&
					motionFeedReady
				}
				isSmallView={isSmallView}
				scope={mediaScope}
				capable={attachmentsCapable}
				refusedAttachments={refusedAttachments}
				conversationId={conversationId}
				labelPending={
					group.row.record.kind === "tool" &&
					labelPending?.has(group.row.record.toolCallId) === true
				}
				labelHoldLate={labelHoldLate === true}
				labelMarked={
					group.row.record.kind === "tool" &&
					labelMarked?.has(group.row.record.toolCallId) === true
				}
				foot={
					suppressClosingLine ? null : (feet.get(group.row.record.id) ?? null)
				}
				closingLineSuppressed={suppressClosingLine}
				undelivered={undeliveredById?.get(group.row.record.id) ?? undelivered}
				answerRail={answerRail}
				responseStamp={responseStamps.get(group.row.record.id)}
				stopping={stopping === true}
				settledSound={settledSoundRowIds.has(group.row.record.id)}
				supplementCondensed={supplementCondensed}
				opensTurn={opensTurn}
				agentMark={agentMark}
				agentName={agentName}
				onInterruptTurn={onInterruptTurn}
				wakeRhythm={wakeRhythm}
				remote={conversationRemote}
				placementKnown={conversationPlacementKnown}
				bridgeRemote={bridgeRemote}
				sideConversation={sideConversation}
			/>
		);
	const renderGroupRef = useRef<RenderGroupFn>(renderGroup);
	renderGroupRef.current = renderGroup;
	const openBarRenderSeqRef = useRef(0);
	openBarRenderSeqRef.current += 1;
	const openBarRenderSeq = openBarRenderSeqRef.current;

	const renderEntry = (entry: ChatEntryOf) => {
		// The Ask replacement and folded bar follow the same turn-head election.
		// Open rows paint their own mark inside renderGroup.
		const entryAvatar =
			entry.kind !== "group" &&
			agentMark &&
			entryCarriesTurnHead(entry, turnHeads) ? (
				<MessageAvatar mark={agentMark} name={agentName} />
			) : null;
		if (entry.kind === "ask") {
			const { card } = entry;
			return (
				<div
					key={card.key}
					className={GAP.item[isSmallView ? 1 : 0]}
					data-inline-ask-tail={entry.fallback ? "" : undefined}
				>
					{entryAvatar}
					<AskCard
						isSmallView={isSmallView}
						ownRow
						requestId={entry.requestId}
						{...("record" in card
							? { record: card.record }
							: { ask: card.ask, onAnswer: inlineAskFeed?.onAnswer })}
					/>
				</div>
			);
		}
		return entry.kind === "bar" ? (
			<TranscriptCopyMenu
				key={`turn-summary:${entry.segment.key}`}
				text={condenseSentence(entry.segment)}
				markdown={condenseSentence(entry.segment)}
			>
				<div className={GAP[entry.segment.gap][isSmallView ? 1 : 0]}>
					{entryAvatar}
					<TurnSummary
						todos={entry.todos}
						recordIds={entry.runIds}
						segmentIds={entry.segment.segmentIds}
						anchorRecordId={entry.segment.firstId}
						durationS={entry.segment.facts.durationS}
						actionCount={entry.segment.facts.actions}
						partial={entry.segment.facts.partial}
						title={entry.segment.facts.title}
						active={entry === activityBar}
						turnActive={entry.segment.turnActive}
						activeStartedAtMs={
							entry === activityBar &&
							working?.clock !== false &&
							!entry.segment.facts.partial
								? ((entry.segment.facts.actions > 0
										? entry.segment.facts.activeStartedAtMs
										: null) ??
									working?.startedAt ??
									activeTurnStartedAtMs ??
									null)
								: null
						}
						activeElapsedBaseS={
							entry === activityBar
								? entry.segment.facts.activeElapsedBaseS
								: undefined
						}
						activePhaseLabel={
							entry === activityBar && working
								? workingActivityHeading(working.activity)
								: undefined
						}
						intents={entry.segment.facts.intents}
						latestIntent={entry.segment.facts.latestIntent}
						activeTool={entry.segment.facts.activeTool}
						recentBrowsing={entry.segment.facts.recentBrowsing}
						recentWebTarget={entry.segment.facts.recentWebTarget}
						webActivityAtMs={entry.segment.facts.webActivityAtMs}
						sessionId={sessionId ?? conversationId ?? null}
						inFlightComposingCount={entry.segment.facts.inFlightComposingCount}
						proseSummary={entry.segment.facts.proseSummary}
						receiptSender={entry.segment.facts.receiptSender}
						group={
							entry.segment.facts.group === null
								? null
								: {
										count: entry.segment.facts.group.count,
										spanS: quietGroupSpanS(entry.segment.facts.group),
										family: entry.segment.facts.group.family,
										firstTs: entry.segment.facts.group.firstTs,
										lastTs: entry.segment.facts.group.lastTs,
									}
						}
						label={entry.segment.label}
						labelKind={entry.segment.labelKind?.kind ?? null}
						firstTs={entry.segment.facts.firstTs ?? null}
						lastTs={entry.segment.facts.lastTs ?? null}
						completed={entry.segment.completed}
						episode={
							entry.segment.internal == null
								? null
								: {
										receipts: entry.segment.internal.receipts,
										active: entry.segment.active && entry.segment.internal.live,
										phaseLine: null,
									}
						}
						open={
							openRuns.has(entry.segment.key) ||
							entry.segment.focusHeld === true
						}
						onOpenChange={getBarOpenHandler(
							entry.segment.key,
							entry.segment.firstId,
							entry.segment.collapsedSpans ??
								(entry.segment.collapsedSpan
									? [entry.segment.collapsedSpan]
									: []),
						)}
						spanExpansion={(() => {
							const barSpans =
								entry.segment.collapsedSpans ??
								(entry.segment.collapsedSpan
									? [entry.segment.collapsedSpan]
									: []);
							if (barSpans.length === 0) return null;
							const errored = barSpans.some(
								(span) => spanStatus[span.spanStartId] === "error",
							);
							const retrying = barSpans.some(
								(span) => spanStatus[span.spanStartId] === "retrying",
							);
							const loadingMore = barSpans.some(
								(span) => spanStatus[span.spanStartId] === "loading-more",
							);
							const loading = barSpans.some(
								(span) => spanStatus[span.spanStartId] === "loading",
							);
							const continuationSpan = barSpans.find(
								(span) => span.continuationAfterId !== undefined,
							);
							return {
								loading,
								retrying,
								loadingMore,
								error: errored,
								onRetry: getBarRetryHandler(
									entry.segment.key,
									entry.segment.firstId,
								),
								continuationAfterId: continuationSpan?.continuationAfterId,
								remainingRows: continuationSpan?.remainingRows,
								onLoadMore: continuationSpan?.continuationAfterId
									? getBarLoadMoreHandler(
											entry.segment.key,
											entry.segment.firstId,
										)
									: undefined,
							};
						})()}
						condensedMedia={
							entry.images.length > 0
								? (expand: () => void) => (
										<FoldMedia
											images={entry.images}
											scope={mediaScope}
											onRevealMore={expand}
											indent="flush"
										/>
									)
								: undefined
						}
						mediaCount={
							entry.segment.condensedMediaCount ?? entry.images.length
						}
					>
						<DeferredTranscriptRows
							render={() =>
								entry.children.map((child, index) =>
									renderGroup(
										index === 0 ? atTraceTierGroup(child) : child,
										true,
										false,
										false,
										index > 0 && child.row.record.kind === "wake",
									),
								)
							}
						/>
					</TurnSummary>
				</div>
			</TranscriptCopyMenu>
		) : (
			renderGroup(
				entry.afterBar ? atItemTierGroup(entry.group) : entry.group,
				entry.suppressClosingLine,
				entry.supplementRun !== undefined &&
					entry.group.row.record.kind === "supplement" &&
					runIsCondensed(entry.supplementRun, openRuns, {
						artifactOwner: entry.group.row.record.anchor,
					}),
				entryCarriesTurnHead(entry, turnHeads),
				false,
				entry.todos,
			)
		);
	};

	/**
	 * The transcript's copy shortcut: `Mod+Shift+C` copies the FOCUSED message
	 * row's visible text, or the current selection when no row is focused.
	 *
	 * WHY THE ROW WINS. The reader's focus names one message, and a stale or
	 * accidental highlight elsewhere must not decide what "copy the message I am
	 * on" means. With no row focused the scroller itself is the stop, and then
	 * the highlight is the only subject there is. It does not move focus, and it
	 * announces through the app's existing info toast - the same channel the
	 * jump refusals use.
	 */
	const handleTranscriptKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (!(event.metaKey || event.ctrlKey) || !event.shiftKey) return;
		if (event.key.toLowerCase() !== "c") return;
		const target = event.target;
		const row =
			target instanceof Element
				? target.closest<HTMLElement>("[data-lo-message-row]")
				: null;
		const recordId = row?.dataset.recordId;
		// O(1) lookup via the reducer's existing `transcript.index` instead of
		// rebuilding a full `Map(transcript.records.map(...))` on every token.
		const recordPosition =
			recordId !== undefined ? transcript.index.get(recordId) : undefined;
		const record =
			recordPosition !== undefined
				? transcript.records[recordPosition]
				: undefined;
		const text = record
			? copyTextForRecord(record)
			: (window.getSelection()?.toString().trim() ?? "");
		if (text.length === 0) return;
		event.preventDefault();
		void copyTarget(text).then((ok) => {
			if (ok) showInfoToast(t("ui.common.actions.copied"));
		});
	};

	const composeCard =
		gate ||
		collapsed ||
		holdPlaceholder ||
		paneUnavailable ||
		stale ||
		(sessionId && sessionId !== conversation)
			? undefined
			: onComposeReply;
	const transcriptColumn = (
		/*
		 * The pane COLUMN, and the scroll box is one child of it.
		 *
		 * Why the extra level: the pane's own statements (the failure notice, the
		 * source-unavailable notice) have to sit OUTSIDE the scrolling content so
		 * they stay visible while a long transcript scrolls.
		 *
		 * THE STALE CAPTION IS NOT ONE OF THEM ANY MORE. It used to be the column's
		 * first child, because inside the scroller it was the OLDEST thing in a
		 * box that opens on its tail (measured on a 36-row stale
		 * transcript at 1280x600: top -2028 in a 560px viewport). Hoisting it fixed
		 * that and cost a layout move: its removal when the page landed grew the
		 * scroller by its own height (33.4px), moving a short, top-aligned transcript
		 * and the pane's top edge. It now lives in the FOOT slot, the NEWEST edge of
		 * the same scroller, which is mounted for every conversation with rows and
		 * so costs nothing when the caption goes (see the foot slot below). The
		 * -2028px case does not recur there - the foot is where a tail-pinned reader
		 * is looking - and the trade is that a reader who scrolls up through the
		 * cached rows during the snapshot wait scrolls the caption off screen.
		 *
		 * `@container/chatcol` lives here for the shared measure the notices use.
		 *
		 * `collapsed` still owns the pane's height, one level down, and the wrapper
		 * collapses with it so a collapsed pane cannot leave the caption behind as
		 * a row of its own.
		 */
		/*
		 * `relative` is what the floating search overlay positions against: its slot
		 * is this column's top-right corner (`thread-search-overlay.tsx`), and an
		 * absolutely positioned child resolves against the nearest positioned
		 * ancestor — which this box was not, so the panel would have been placed
		 * against the page and floated over the chat header. The class is inert for
		 * every other reader of this column (no offsets, no z-index, same box).
		 */
		<div
			className={cn(
				CHAT_COLUMN_CONTAINER,
				/*
				 * No transition on this flip (QA round 1, Q3): reduced motion's global
				 * 0.01 ms cap turns the initial `transition-property: all` into a
				 * one-frame transition, which painted the first send with this column
				 * still collapsed (64 px) and the echo under the header - the composer
				 * band carries the same class for the same reason.
				 */
				"transition-none",
				collapsed
					? "relative h-0 grow-0 overflow-hidden"
					: // `min-h-16`, not `min-h-0`: the docked ask (70% of the column, see
						// `chat-content.tsx`) may squeeze the transcript, but never to
						// nothing - a few rows of the conversation stay as context for
						// the question (ask-card QA round 2, Q1). `basis-0` (via
						// `flex-1`): the transcript takes only LEFTOVER space and never
						// competes with the dock by basis. With a content basis the two
						// shared a deficit in proportion, so the dock's proposal summary
						// shrank to one line while the transcript still sat 56 px above
						// its floor (ask-card design round 2, D6/S1).
						"relative flex min-h-16 flex-1 basis-0 flex-col",
			)}
		>
			{/*
			 * THE SOURCE-UNAVAILABLE NOTICE (design round 1, §1/§2). A polite,
			 * NON-TERMINAL statement: the conversation is readable, its durable rows
			 * are correct, only the SOURCE-INDEX wave that would confirm message
			 * order has failed for now. It is deliberately NOT the failure notice - it
			 * does not set `status`, does not enter `canonicalTranscriptTerminal`, and
			 * does not retire the working claim, so the working line keeps painting
			 * beside it (the `RestoredRunning` shape). It sits in the pane column,
			 * outside the scroller, because it must stay visible while a long
			 * transcript scrolls and a collapsed pane must not clip it.
			 *
			 * GATED ON THE FLAG ALONE (§4): never on `journal_order_state ===
			 * "unsupported"`. A local-only daemon that cannot order a peer source has
			 * nothing to retry, and `unsupported` never sets the flag, so that frame is
			 * pixel-identical to the no-flag baseline. Any transport statement outranks
			 * it (§3): shown only while the stream is live and the pane is neither
			 * missing nor stale, so the pane never makes two claims at once.
			 */}
			{transcript.journalSourceUnavailable === true &&
				status === "live" &&
				!missing &&
				!stale && (
					<output
						data-lo-source-unavailable
						className={cn(
							"flex shrink-0 flex-wrap items-center gap-3 px-4 pt-4",
							CHAT_MEASURE,
						)}
					>
						<p className="text-body-sm text-warning">
							{t("ui.chat.canonical.transcript.source_unavailable")}
						</p>
						{/*
						 * The SAME control the failure notice carries, not a new one: same prop,
						 * same label, same accessible name - the two are never on screen together
						 * (this one is gated to a live, non-failed pane), so there is no duplicate
						 * name. Pressing it clears the flag at once (see `reopen`).
						 */}
						<Button variant="outline" size="sm" onClick={onReconnect}>
							{t("ui.chat.canonical.transcript.reconnect")}
						</Button>
					</output>
				)}
			{/*
			 * §D5's placement: the rail is a SIBLING of the scroll box, not a child
			 * of it — an absolutely-positioned child of an `overflow: auto` box
			 * scrolls away with the content it is supposed to index. This wrapper
			 * exists to give the two a box whose height IS the scroller's: the
			 * column also holds the pane's notices above it (when they
			 * paint), and `inset-y-0` against the column would draw the rail over
			 * them. Layout is the wrapper's only job: it takes the
			 * scroller's place in the column's flex (`min-h-0 grow`) and hands it
			 * straight back, so the scroll box's own box, its reserved gutter and
			 * the bottom anchor all behave exactly as before.
			 */}
			<div className={cn("relative flex min-h-0 grow flex-col")}>
				{/*
				 * THE RAIL COMES FIRST IN THE DOM (UX round 1, U3): it is the
				 * transcript's navigation affordance, and it used to sit after
				 * the scroller, so reaching its ticks meant tabbing through
				 * every focusable row (46 Tabs from the composer, measured).
				 * The rail is absolutely positioned, so DOM order costs no
				 * pixels - the column's first tab stop is the rail now. It DOES
				 * cost paint order, which the rail's own wrapper answers: the rail
				 * carries `z-10` because the scroller below it is positioned too
				 * (`relative` + `translateZ(0)`), and without it the scroller's box
				 * would take every pointer aimed at a tick (the scene's hover legs
				 * went dead on this change until the rail carried z; measured). Its
				 * props carry the one fact the component owns and the hook
				 * does not - which conversation, so a session switch drops any
				 * open card - plus the two callbacks; `building` is the hook's
				 * index state, not the rail's to derive.
				 */}
				<TranscriptCheckpointRail
					regionRef={containerRef}
					rows={rows}
					checkpoints={checkpoints.checkpoints}
					railEntries={checkpoints.railEntries}
					virtualCue={virtualCue}
					presentedHead={virtualCueHead}
					sessionId={sessionId ?? ""}
					getResidentRecord={getResidentRecord}
					building={checkpoints.building}
					/*
					 * The callback itself, not an inline arrow (UI perf audit A6): the rail
					 * is `memo`ised, and a fresh arrow each render would break the prop
					 * comparison on its own. `jumpToCheckpoint` is already a `useCallback`
					 * that returns void, so the wrapper bought nothing.
					 */
					onJump={jumpToCheckpoint}
				/>
				<div
					ref={containerRef}
					data-lo-canonical-transcript={true}
					/*
					 * The transcript is a tab stop, and that is an accessibility fix rather
					 * than a nicety.
					 *
					 * Paging responds to Home/PageUp/ArrowUp through a `keydown` listener on
					 * THIS element, but a plain scrolling div is not in the tab order, so
					 * nothing a keyboard reader could do would deliver those keys. Measured
					 * on the previous head: 40 Tab presses never entered the transcript, and
					 * in the state a reader arrives in it contained zero focusable elements
					 * — so with the click-only button gone, older history was unreachable
					 * without a pointer. A scrollable region is independently required to be
					 * keyboard-operable (WCAG 2.1.1); this satisfies both at once.
					 *
					 * `role="log"` with a name is what makes the stop explicable when it is
					 * announced, instead of an unlabelled group the reader has to probe.
					 *
					 * The stop is keyed on the ROWS, which is the only thing it is for: paging
					 * acts on scrollable content, and a row-less pane has none, so Home/PageUp/
					 * ArrowUp have no target there and a stop on it would be a focus trap with
					 * nothing behind it (the notice's own control stays focusable, and the
					 * statement stays in the reading order). Keying it on `collapsed ||
					 * holdPlaceholder` was a proxy for "no rows" - both imply it - and the hold
					 * no longer covers every row-less pane, because a pane with a statement of
					 * its own paints that instead of the placeholder. The proxy stopped
					 * agreeing with the property it stood for, so the property is read directly
					 * - and the property now differs from the hold in the OTHER direction too:
					 * a pane HOLDING a cached paint has records in state and no rows on screen,
					 * so it is `holdPlaceholder`, not the record count, that keeps the stop off
					 * that pane.
					 *
					 * THE TURN ORDER OF THOSE STOPS USED TO COST ONE PRESS PER ROW, AND IT NO
					 * LONGER DOES (UX round 1, U4; QA round 1, Q5). While the control was
					 * revealed by the row's hover it was permanently mounted, and `opacity-0`
					 * kept its place in the tab order by design - so a window of mounted rows
					 * charged the keyboard reader one press per quotable turn, oldest first,
					 * and the newest answer was the farthest away. The trigger is a highlight
					 * now, and with no highlight of this turn's the control is absent from the
					 * DOM rather than hidden, so it contributes no stop at all. The keyboard
					 * path is the one the operator's own ask implies: make a highlight
					 * (shift+arrows, shift+click), Tab to the control that appears, press it.
					 *
					 * The alternative recorded at the time - a shortcut key - stays a new
					 * interaction rather than a fix to this one, and nothing here needs it:
					 * the walk it was proposed to remove is gone.
					 */
					data-chat-region="transcript"
					data-region-entry
					/*
					 * §C4's third region, and the stop that was already here. The spec's landmark
					 * name for it is `Conversation` (the three it lists are `Chats`,
					 * `Conversation`, `Message composer`), shortened from `Conversation
					 * transcript` because the region IS the transcript - the word was doing the
					 * role's work twice.
					 *
					 * WHY NOT THE `<main>` AROUND IT: a region marker claims its element for the
					 * `F6` walk on every route it renders on, and `<main>` is the shell's, drawn
					 * for Settings and Agents too. The scroller exists only where there is a
					 * conversation, which is exactly where this region exists.
					 *
					 * §C4 also asks for "arrow keys between turns" and that is deliberately NOT
					 * built: the bare arrows are this scroller's own paging keys
					 * (`use-scroll-paging.ts`'s `Home`/`ArrowUp`/`PageUp`/`ArrowDown` case), and
					 * a keyboard-operable scroll region is a WCAG 2.1.1 requirement rather than a
					 * preference - taking the arrows for a turn walk would trade one accessible
					 * gesture for another. The transcript's own stop, which is the half the
					 * finding is about, is here.
					 */
					tabIndex={transcript.records.length === 0 || holdPlaceholder ? -1 : 0}
					role={domWindow.enabled ? "region" : "log"}
					aria-live={domWindow.enabled ? "off" : undefined}
					data-lo-transcript-scroll
					data-lo-dom-window={domWindow.enabled ? "on" : "off"}
					data-lo-dom-window-reason={domWindow.reason}
					data-lo-dom-pinned={domWindow.pinned}
					aria-label={chatRegionLabel("transcript")}
					// Only the transport-down statement is a hint; the live button has
					// its own accessible name and needs no duplicate announcement.
					aria-describedby={
						showOlderHistory && transportDown && slotState === "windowed"
							? OLDER_HISTORY_HINT_ID
							: undefined
					}
					/*
					 * The focus guard's two inputs (see `focusedRecordId` above): React's
					 * onFocus/onBlur are focusin/focusout at this container, so focus
					 * arriving anywhere inside updates the held row and focus leaving the
					 * scroller clears it.
					 */
					onFocus={handleTranscriptFocus}
					onBlur={handleTranscriptBlur}
					onPointerDown={handleTranscriptPointerDown}
					onWheel={handleTranscriptWheel}
					onClick={handleTranscriptClick}
					onKeyDown={handleTranscriptKeyDown}
					className={cn(
						// `min-h-0`, not `h-full`: this is the flex child that must absorb
						// the column's leftover height. `h-full` resolves its flex base to
						// the FULL container height, so the base sum overshot the container
						// by the header plus the composer and the deficit was taken out of
						// the header - which is why the header rendered a different height
						// depending on how tall the composer happened to be.
						//
						// `scrollbar-gutter: stable both-edges` because this is the scroll
						// container and the composer below it is not. An 8px scrollbar takes
						// its width off the right of THIS content box only, so `mx-auto`
						// centred the transcript 4px left of the composer - a permanent
						// misalignment between the two elements the eye most wants aligned.
						// Reserving the gutter on both edges restores a symmetric content
						// box: measured in the running app, the centre delta goes 4px -> 0.
						// `stable` alone would reserve only the right edge and keep it.
						//
						// The mask that dissolves the top edge under the chat header is NOT a
						// class here: it is a scroll-driven animation with a `@supports`
						// fallback, which no utility can express, so it lives in
						// `styles/index.css` keyed on `data-lo-canonical-transcript` - the
						// attribute the transcript's own container already carries. A mask
						// changes neither the box's size nor its layout, so the scroll
						// region, the reserved gutter and the bottom anchor autoscroll reads
						// are all as they were.
						"relative flex w-full flex-col [scrollbar-gutter:stable_both-edges] will-change-[scroll-position] [overflow-anchor:auto] [transform:translateZ(0)]",
						collapsed
							? "h-0 grow-0 overflow-hidden p-0"
							: "min-h-0 grow overflow-auto px-4 pt-6 pb-4",
					)}
				>
					{perf && (
						<span data-lo-perf className="sr-only" aria-hidden="true">
							{perf}
						</span>
					)}
					{/*
					 * The settle announcement (see the effect beside the collapse plan):
					 * `output` with `aria-live="polite"`, the idiom the older-history
					 * slot and the aside panel already use — a quiet statement of a
					 * transition the reader did not initiate. The data attribute is
					 * what tells this region from the slot's (both are `output`s with
					 * `aria-live`), for a rig and for the behaviour suite.
					 */}
					<output
						data-condense-announcement=""
						className="sr-only"
						aria-live="polite"
					>
						{condenseAnnouncement}
					</output>
					<div
						ref={contentRef}
						data-lo-transcript-content
						/*
						 * THE COLUMN'S ONE SELECTION FACT (operator report, 2026-10-19).
						 *
						 * `selectionActive` is already derived here, on `selectionchange`,
						 * against this scroller - one listener, one answer. Every selection
						 * toolbar in the transcript reads that same event, but each used to
						 * act on its own reading, and the row's own cluster acted on none of
						 * them: a drag therefore painted the selection strip AND the answer's
						 * Copy/Speak/Fork row at once (measured: 84 of 87 drag frames on the base tree). The
						 * marker publishes the one answer to the stylesheet, which hides every
						 * row cluster while it is set - synchronous with this commit, because
						 * the attribute and the hidden cluster are in the same paint.
						 *
						 * It is NOT the same fact as `data-lo-selection-active` on a row: that
						 * one says "a strip owns THIS row's seat" and drives the inert/
						 * aria-hidden writes; this one says "a selection exists in the
						 * transcript, so the row toolbars are not the toolbar". Both are kept,
						 * and the stylesheet keys the cluster rule off this one because it is
						 * true for a selection the quote toolkit does not own as well.
						 */
						{...(selectionActive ? { "data-lo-selection-live": "" } : {})}
						/*
						 * `!topAnchor && "mt-auto"` IS THE BOTTOM PACKING FOR PARTIAL TAILS.
						 *
						 * The scroller above is a normal top-down `flex-col` box, so short
						 * complete conversations naturally sit at the top without needing an
						 * extra margin. For a partial tail (cached fragment or incomplete
						 * history where `topAnchor` is false), `mt-auto` absorbs positive free
						 * space above the column so the partial suffix hugs the composer rather
						 * than jumping down when a taller page replaces it; the moment the
						 * column overflows there is no positive free space, so `mt-auto`
						 * resolves to zero cleanly without clipping the top (never
						 * `justify-end`).
						 *
						 * The empty state is untouched by it: a collapsed pane is `h-0` (see
						 * `collapsed` above), so there is no free space for a margin to absorb
						 * and the centred splash is unaffected. And a transcript shorter than the
						 * pane never scrolls, so the mask stays inert (the ramp note in
						 * `styles/index.css`).
						 */
						className={cn(
							"relative flex flex-col transition-none",
							sentPrompt && "shrink-0",
							!topAnchor && "mt-auto",
							CHAT_MEASURE,
						)}
					>
						{/* The state this element exists for: the frame BEFORE the conversation's
				    first page, when there is nothing of it to paint yet - either because
				    the pane holds no records at all, or because every record it holds is
				    this window's cached memory of the conversation and the page that would
				    make them paintable is still owed (see `transcriptPaneHoldsPlaceholder`).
				    Rendered inside the content column so it lands at the same inset and the
				    same bottom anchor the rows will, rather than at the pane's centre in
				    the composer band. */}
						{/* A peer's conversation says "syncing" only while its history is
				    unproven, the same gate as the older slot's row below: the hold
				    can also be the LOCAL settings-filter wait (`holdFiltering`) over
				    a peer conversation already read, and that is not a sync (code
				    review round 1, C2). */}
						{holdPlaceholder && (
							<ConversationLoadingIndicator
								variant={remote && !hydrationProven ? "remote" : "cold"}
								isSmallView={isSmallView}
							/>
						)}
						{aidaWake &&
							transcript.records.length === 0 &&
							!missing &&
							!holdFiltering && (
								<AidaWakeStatus
									{...aidaWake}
									footWorking={
										footWorking
											? {
													activity: footWorking.activity,
													phase: footWorking.phase,
													startedAt: footWorking.startedAt,
													clock: footWorking.clock,
												}
											: null
									}
								/>
							)}
						{/* Durable pages, then the local window, then the proven start.
						    Omit the empty box in a fresh short view; once the reserve has
						    been used, keep it independent of the marker's visibility. */}
						{/* NOT while the paint is cached: a cache entry carries no paging
				    cursor (its rows are trimmed), which the slot reads as `exhausted`
				    and says "Start of conversation" over a transcript that may be a
				    thousand messages in. Measured on a captured frame, not inferred.
				    The loading indicator in the foot slot below already says the view is
				    still being checked.
				    AND NOT WHILE THE FILTER IS HELD (`holdFiltering`): the slot is the
				    top of a conversation, and a conversation whose rows are withheld for
				    a settings answer is not a conversation this pane has painted. The
				    two land in the same commit, which is the whole point of the hold. */}
						{showOlderHistoryReserve && <OlderHistorySlotReserve />}
						{showOlderHistory && (
							<OlderHistorySlot
								/* A new conversation or clear must not inherit the old
								 * history action's focus handoff. Namespaced so it cannot
								 * collide with the sibling row-list provider keyed by
								 * `${foldKey}:${transcript.viewEpoch}` (D1). */
								key={`older-history:${pagingSessionKey}:${transcript.viewEpoch}`}
								state={slotState}
								showConversationStart={showConversationStart}
								compactStartSlot={compactStartSlot}
								slotRef={startSlotRef}
								/* For a peer's conversation whose history is not yet proven,
								 * the slot's pending row IS the sync (the `unproven` arm's
								 * retry, or the warm re-arm's walk), so it says so; once a
								 * page has proven the history, an earlier page is an ordinary
								 * older-page load. */
								loadingVariant={remote && !hydrationProven ? "remote" : "older"}
								transportDown={transportDown}
								focusReturnRef={containerRef}
								onLoadOlder={requestOlder}
								/* The `unproven` arm's control: the same read the cold
								 * open fires, re-asked by the reader's own hand. */
								onRetryHydration={onRetryHydration}
							/>
						)}

						{/*
						 * THE STALE INDICATOR IS NOT PAINTED IN HERE EITHER (design round 2, D10):
						 * it is stated ONCE, in the foot slot below, and `stale-caption.test.mjs`
						 * counts it. An earlier shape painted the same sentence twice on every
						 * short pane - once pinned above the scroller, once immediately above the
						 * first bubble - and a long transcript hid the second copy above the
						 * fold, which is why only the ordinary and narrow fixtures showed it.
						 *
						 * This surface's contract is ONE caption for one status, and a status the
						 * reader has already read is not improved by being repeated.
						 *
						 * The cold loading state is not rendered here either: it is the shared
						 * `ConversationLoadingIndicator`, inside the content column above, because
						 * the pane's own decision module (`transcript-pane.ts`) is the single
						 * authority for when a row-less pane holds a placeholder.
						 */}
						{missing ? (
							/*
							 * The named state for a conversation this machine does not have,
							 * and its way out. It replaces the whole status block rather than
							 * sitting beside it: the failure notice and `Reconnecting` both
							 * describe a TRANSPORT that may recover, and this is not that.
							 *
							 * The action clears the selection, which lands the reader on the
							 * catalogue's own empty state — the only thing that can be done
							 * about a conversation that no longer exists. It is NOT a retry:
							 * retrying asks a question whose answer is about the session.
							 */
							<div className="mb-4 flex flex-col gap-2">
								{/*
								 * `id` is what the refused composer points its `aria-describedby` at
								 * (UX round 1, U3): this sentence is the pane's statement of WHY the box
								 * takes nothing, and it is the only one that survives the box being
								 * non-empty. The name lives in `../missing-session-notice` so the two
								 * components cannot spell it differently.
								 */}
								<p
									id={MISSING_SESSION_NOTICE_ID}
									className="text-body-sm text-ink"
									data-missing-session-notice={missingNotice.kind}
								>
									{t(missingNotice.title)}
								</p>
								{/* `wrap-anywhere`: a device name can be one long unbroken word. */}
								<p className="wrap-anywhere text-ink-dim text-meta">
									{missingNotice.kind !== "access-ended"
										? t(missingNotice.detail)
										: missingNotice.device
											? t("ui.chat.canonical.access_ended.detail_device", {
													device: missingNotice.device,
												})
											: t("ui.chat.canonical.access_ended.detail")}
								</p>
								{missingNotice.kind === "access-ended" ? (
									// A question again, not a way out: the owner can restore
									// access at any time, and the next read is what notices.
									<Button
										variant="outline"
										size="sm"
										className="self-start"
										onClick={onReconnect}
									>
										{t(missingNotice.action)}
									</Button>
								) : missingNotice.kind === "temporary" ? (
									<div className="flex flex-wrap gap-2">
										{missingNotice.actions.map((action) => (
											<Button
												key={action.key}
												variant="outline"
												size="sm"
												data-temporary-tombstone-action={
													action.temporary ? "new" : "back"
												}
												onClick={() => {
													// The generic press's own path (the draft follows the
													// reader, the address leaves the dead id), with the
													// temporary switch on for "New temporary chat".
													const store = useCanonicalSessionsStore.getState();
													const key = store.startNewChat(conversationId);
													if (action.temporary)
														store.setDraftTemporary(key, true);
													onStartNewChat?.();
												}}
											>
												{t(action.key)}
											</Button>
										))}
									</div>
								) : (
									<Button
										variant="outline"
										size="sm"
										className="self-start"
										/*
										 * THE WORDS THE DEAD CONVERSATION'S BOX HELD FOLLOW THE READER
										 * (the operator's report, 2026-10-23). Clearing the selection alone
										 * left no draft at all: the pane fell to its residue arm and the text
										 * stayed filed under the conversation that is gone - present on disk,
										 * addressed by nothing on screen. `startNewChat` is the store's own
										 * answer to that rule (a draft follows the user back, or it is
										 * discarded), and `conversationId` is the identity this pane's composer
										 * uses - the same value `composerIdentityFor` answers here, threaded as
										 * the pane's identity, never recomputed from the draft and session ids.
										 */
										onClick={() => {
											// Read at click time rather than subscribed: this component
											// must not re-render every time the catalogue does.
											useCanonicalSessionsStore
												.getState()
												.startNewChat(conversationId);
											/*
											 * AND THE ADDRESS FOLLOWS (agent review round 1 / QA round 1,
											 * Q1): the store has staged the new chat and cleared the dead
											 * selection, so leaving the route on the dead id would make a
											 * reload re-open the conversation this press just left.
											 */
											onStartNewChat?.();
										}}
									>
										{t("ui.chat.canonical.transcript.start_new_chat")}
									</Button>
								)}
							</div>
						) : null}

						{status === "unavailable" && failure && (
							/*
							 * One sentence and the one action that helps.
							 *
							 * The sentence is the PRODUCT's, not the transport's:
							 * `failure.statement` is translated from the relay's machine detail by
							 * `shared/desktop-stream-notice.ts`, so the packaged app and the
							 * browser harness paint the same words for the same failure - which is
							 * what was broken when the frame showed "The event stream ended." and
							 * the shipped relay said "The event stream was refused (401)."
							 * (design round 1, D1).
							 *
							 * It sits at the reading register the contract gives something the
							 * reader must act on (D2): `text-meta` is the caption step, and this
							 * was the bottom 4% of a 648px void. The block is edge-aligned with the
							 * composer by sharing the column container above, and its bottom
							 * margin is small so the notice reads as attached to the composer
							 * rather than floating in the pane.
							 *
							 * The control is named for what it DOES (D4): the shell carries a
							 * legacy banner whose "Retry" re-probes a different API, and two
							 * controls with one accessible name and two actions reached a keyboard
							 * user together. `action === null` means reconnecting cannot help, so
							 * no control is painted rather than one that cannot work (Q-2).
							 */
							<div
								data-lo-session-failure
								className="mb-1 flex flex-wrap items-center gap-3"
							>
								<p className="text-body-sm text-danger">{failure.statement}</p>
								{failure.action === "reconnect" && (
									<Button variant="outline" size="sm" onClick={onReconnect}>
										{t("ui.chat.canonical.transcript.reconnect")}
									</Button>
								)}
							</div>
						)}
						{status === "reconnecting" && !deferReconnectNotice && (
							// Reading register, not the caption step: during the retry window
							// this is the pane's only statement, and it has to be perceivable
							// (design round 1, D3).
							<p className="mb-4 text-body-sm text-ink-dim">
								{t("ui.chat.canonical.transcript.reconnecting")}
							</p>
						)}

						{/* Rows are suppressed for a conversation that is not there: the pane
				    must not paint its last memory of a session the backend says is
				    gone, because nothing on screen could then be trusted and there is
				    no state to reconcile to - and for one that is still ARRIVING with
				    nothing to show (`holdPlaceholder`: no records, a page owed) or with
				    the settings answer owed (`holdFiltering`). A CACHED paint is neither:
				    its rows paint at once, labelled by the caption in the foot slot. */}
						{!missing && !holdPlaceholder && !holdFiltering && (
							/*
							 * THE PANE THIS CONVERSATION'S LINKS OPEN INTO, provided once for the
							 * whole row list rather than threaded through the rows: the anchor that
							 * a press lands on is inside `MarkdownRenderer` (which every markdown
							 * surface in the app renders and which has no pane of its own) and the
							 * toolbar that offers the same open is a sibling of it, so a prop would
							 * have to reach both from here anyway. `conversationId` is exactly the
							 * canvas store's key for this pane, and it is the SAME value the rows
							 * already receive for their quotes and the canvas dock below is given as
							 * its `conversationId` - one identity, one source.
							 *
							 * Absent (stories, the run panel's child reader) the provider still
							 * mounts and answers `null`, so those surfaces keep the OS hand-off
							 * they had and nothing about their tree changes shape.
							 */
							<TranscriptViewStateContext.Provider
								key={`${foldKey}:${ledger.rowEpoch}`}
								value={viewState.current.store}
							>
								<CanvasPaneProvider conversationId={conversationId}>
									{/*
									 * THE ROWS, WITH §E2's AGGREGATION TIER APPLIED.
									 *
									 * `foldRuns` decides which consecutive actions become one summary
									 * line, and it never reorders them: the fold is keyed by its FIRST
									 * row, so it cannot claim a place ahead of the action that opens it,
									 * and the rows inside it are the same `TranscriptRow`s with the same
									 * ids in the same DOM - which is what keeps every `data-record-id`
									 * lookup (the failure jump among them) working the same whether a
									 * run happens to be folded or not.
									 *
									 * ONE THING THE FOLD NEEDS FROM MAIN THAT THE ROWS DO NOT CARRY THEMSELVES:
									 * `labelPending` is a Set on this component and a BOOLEAN on the row,
									 * resolved here for #490's reason (see `TranscriptRow`'s props). The
									 * fold onto `origin/main` that brought #490 under this redesign removed
									 * the `visible.map` this replaced, so the resolution is re-expressed at
									 * the two call sites rather than kept as main's single one - and the
									 * SAME treatment applies to #520's `labelHoldLate`/`labelMarked` pair:
									 * the Set resolves against the row's own `toolCallId` at each call site,
									 * so a held or mark-ended row states its column inside a fold exactly
									 * as it would standing alone.
									 */}
									<div
										ref={entriesRef}
										data-lo-transcript-entries
										className="flex shrink-0 flex-col"
									>
										{domWindow.pieces.map((piece) => {
											if (piece.kind === "spacer")
												return (
													<div
														key={`spacer:${piece.start}:${piece.end}`}
														aria-hidden="true"
														data-lo-transcript-spacer
														className="shrink-0"
														style={{
															height: piece.height,
															overflowAnchor: "none",
														}}
													/>
												);
											const slot = slots[piece.index];
											const descriptor = descriptors[piece.index];
											if (descriptor.omitted) return null;
											const firstFact = entryFacts[slot.indices[0]];
											const gap = GAP_PX[firstFact.gap];
											const oldPlan = previousSlotPlan.current;
											const structural =
												oldPlan.representations.get(slot.key) !==
												firstFact.representation;
											let fromHeight: number | null = null;
											let fromFirstHeight: number | null = null;
											if (structural) {
												// Resolve outgoing entries in O(K) via the indexed plan
												// instead of scanning all `oldPlan.entries` per slot.
												const oldPieces: EntryDescriptor[] = [];
												const seenOld = new Set<string>();
												const direct = oldPlan.byKey.get(slot.key);
												if (direct) {
													seenOld.add(direct.key);
													oldPieces.push(direct);
												}
												const currentIdSet =
													descriptor.recordIds.length > 4
														? new Set(descriptor.recordIds)
														: null;
												for (
													let i = 0;
													i < descriptor.recordIds.length;
													i += 1
												) {
													const candidate = oldPlan.byRecordId.get(
														descriptor.recordIds[i],
													);
													if (!candidate || seenOld.has(candidate.key))
														continue;
													if (
														candidate.recordIds.length > 0 &&
														candidate.recordIds.every((id) =>
															currentIdSet !== null
																? currentIdSet.has(id)
																: descriptor.recordIds.includes(id),
														)
													) {
														seenOld.add(candidate.key);
														oldPieces.push(candidate);
													}
												}
												// Read only the changing span's outgoing height on a
												// genuine structural representation swap (`structural`
												// is false on streaming prose tokens). When windowed,
												// use cached heights from `oldPlan`; when `!domWindow.enabled`,
												// read the live outgoing slot via O(1) `slotElementsRef`
												// so slots that grew after mount collapse smoothly (R1-3 / U3).
												let heightSum = 0;
												let allDefined = oldPieces.length > 0;
												let firstHeight: number | undefined;
												for (let i = 0; i < oldPieces.length; i += 1) {
													const oldEntry = oldPieces[i];
													let h: number | undefined;
													if (domWindow.enabled) {
														h = oldPlan.heights.get(oldEntry.key);
													} else {
														const el = slotElementsRef.current.get(
															oldEntry.key,
														);
														if (el?.isConnected) {
															h = el.getBoundingClientRect().height;
														}
													}
													if (h === undefined) {
														const extent = slotExtents.current.get(
															oldEntry.key,
														);
														h =
															extent !== undefined
																? extent.height + extent.gap
																: oldPlan.heights.get(oldEntry.key);
													}
													if (h === undefined) {
														allDefined = false;
														break;
													}
													if (i === 0) firstHeight = h;
													heightSum += h;
												}
												if (allDefined) fromHeight = heightSum - gap;
												const firstOldGap =
													slotExtents.current.get(slot.key)?.gap ?? gap;
												fromFirstHeight =
													firstHeight === undefined
														? null
														: firstHeight - firstOldGap;
											}
											const slotSessionKey = `${foldKey}:${transcript.viewEpoch}`;
											const anchorHeader =
												firstFact.candidate ||
												firstFact.representation !== "inline";
											if (slot.indices.length === 1) {
												const entry = chatEntries[slot.indices[0]];
												if (entry.kind === "group") {
													const rec = entry.group.row.record;
													return (
														<UnifiedTranscriptSlot
															key={slot.key}
															slotKind="group"
															entryKey={slot.key}
															signature={descriptor.signature}
															sessionKey={slotSessionKey}
															expanded={false}
															anchorHeader={anchorHeader}
															recordIds={descriptor.recordIds}
															representation={firstFact.representation}
															gap={gap}
															media={firstFact.media}
															live={paneIsLive}
															active={descriptor.active === true}
															arrival={false}
															fromHeight={fromHeight}
															fromFirstHeight={fromFirstHeight}
															layout={scrollLayout}
															extents={slotExtents.current}
															onSlotElement={registerSlotElement}
															entry={entry}
															restoreClamp={restoreClampId === rec.id}
															enter={arriving.has(rec.id)}
															openingEcho={
																pagingNewSession &&
																transcript.openingSendId === rec.id
															}
															animateStream={
																rec.kind === "assistant" &&
																rec.streaming &&
																motionFeedReady
															}
															isSmallView={isSmallView}
															mediaScope={mediaScope}
															attachmentsCapable={attachmentsCapable}
															refusedAttachments={refusedAttachments}
															conversationId={conversationId}
															sessionCwd={frontend?.cwd}
															approvalEpoch={frontend?.epoch ?? null}
															labelPending={
																rec.kind === "tool" &&
																labelPending?.has(rec.toolCallId) === true
															}
															labelHoldLate={labelHoldLate === true}
															labelMarked={
																rec.kind === "tool" &&
																labelMarked?.has(rec.toolCallId) === true
															}
															foot={
																entry.suppressClosingLine
																	? null
																	: (feet.get(rec.id) ?? null)
															}
															undelivered={
																undelivered?.recordId === rec.id
																	? undelivered
																	: (undeliveredById?.get(rec.id) ?? null)
															}
															answerRail={answerRail}
															responseStamp={responseStamps.get(rec.id)}
															stopping={stopping === true}
															settledSound={settledSoundRowIds.has(rec.id)}
															supplementCondensed={
																entry.supplementRun !== undefined &&
																rec.kind === "supplement" &&
																runIsCondensed(entry.supplementRun, openRuns, {
																	artifactOwner: rec.anchor,
																})
															}
															marksHead={firstFact.marksHead}
															agentMark={agentMark}
															agentName={agentName}
															onInterruptTurn={onInterruptTurn}
															remote={conversationRemote}
															placementKnown={conversationPlacementKnown}
															bridgeRemote={bridgeRemote}
															sideConversation={sideConversation}
														/>
													);
												}
												if (entry.kind === "bar") {
													const barSpans =
														entry.segment.collapsedSpans ??
														(entry.segment.collapsedSpan
															? [entry.segment.collapsedSpan]
															: []);
													const hasSpans = barSpans.length > 0;
													const continuationSpan = hasSpans
														? barSpans.find(
																(span) =>
																	span.continuationAfterId !== undefined,
															)
														: undefined;
													const isActivityBar = entry === activityBar;
													const barArrival =
														arriving.size > 0 &&
														descriptor.recordIds.some((id) => arriving.has(id));
													return (
														<UnifiedTranscriptSlot
															key={slot.key}
															slotKind="bar"
															entryKey={slot.key}
															signature={descriptor.signature}
															sessionKey={slotSessionKey}
															expanded={firstFact.open}
															anchorHeader={anchorHeader}
															recordIds={descriptor.recordIds}
															representation={firstFact.representation}
															gap={gap}
															media={firstFact.media}
															live={paneIsLive}
															active={descriptor.active === true}
															arrival={barArrival}
															fromHeight={fromHeight}
															fromFirstHeight={fromFirstHeight}
															layout={scrollLayout}
															extents={slotExtents.current}
															onSlotElement={registerSlotElement}
															entry={entry}
															isSmallView={isSmallView}
															isActivityBar={isActivityBar}
															activityWorking={isActivityBar ? working : null}
															activeTurnStartedAtMs={
																isActivityBar ? activeTurnStartedAtMs : null
															}
															sessionId={sessionId ?? conversationId ?? null}
															marksHead={firstFact.marksHead}
															agentMark={agentMark}
															agentName={agentName}
															mediaScope={mediaScope}
															onOpenChange={getBarOpenHandler(
																entry.segment.key,
																entry.segment.firstId,
																barSpans,
															)}
															hasSpans={hasSpans}
															spanLoading={
																hasSpans &&
																barSpans.some(
																	(span) =>
																		spanStatus[span.spanStartId] === "loading",
																)
															}
															spanRetrying={
																hasSpans &&
																barSpans.some(
																	(span) =>
																		spanStatus[span.spanStartId] === "retrying",
																)
															}
															spanLoadingMore={
																hasSpans &&
																barSpans.some(
																	(span) =>
																		spanStatus[span.spanStartId] ===
																		"loading-more",
																)
															}
															spanError={
																hasSpans &&
																barSpans.some(
																	(span) =>
																		spanStatus[span.spanStartId] === "error",
																)
															}
															continuationAfterId={
																continuationSpan?.continuationAfterId
															}
															remainingRows={continuationSpan?.remainingRows}
															onRetry={
																hasSpans
																	? getBarRetryHandler(
																			entry.segment.key,
																			entry.segment.firstId,
																		)
																	: undefined
															}
															onLoadMore={
																continuationSpan?.continuationAfterId
																	? getBarLoadMoreHandler(
																			entry.segment.key,
																			entry.segment.firstId,
																		)
																	: undefined
															}
															openRenderToken={
																firstFact.open ? openBarRenderSeq : null
															}
															renderGroupRef={renderGroupRef}
														/>
													);
												}
												return (
													<UnifiedTranscriptSlot
														key={slot.key}
														slotKind="ask"
														entryKey={slot.key}
														signature={descriptor.signature}
														sessionKey={slotSessionKey}
														expanded={false}
														anchorHeader={false}
														recordIds={descriptor.recordIds}
														representation={firstFact.representation}
														gap={gap}
														media={false}
														live={paneIsLive}
														active={false}
														arrival={false}
														fromHeight={fromHeight}
														fromFirstHeight={fromFirstHeight}
														layout={scrollLayout}
														extents={slotExtents.current}
														onSlotElement={registerSlotElement}
														entry={entry}
														isSmallView={isSmallView}
														marksHead={firstFact.marksHead}
														agentMark={agentMark}
														agentName={agentName}
														onAnswer={inlineAskFeed?.onAnswer}
													/>
												);
											}
											const hasMedia = slot.indices.some(
												(index) => entryFacts[index].media,
											);
											return (
												<UnifiedTranscriptSlot
													key={slot.key}
													slotKind="multi"
													entryKey={slot.key}
													signature={descriptor.signature}
													sessionKey={slotSessionKey}
													expanded={firstFact.open}
													anchorHeader={anchorHeader}
													recordIds={descriptor.recordIds}
													representation={firstFact.representation}
													gap={gap}
													media={hasMedia}
													live={paneIsLive}
													active={descriptor.active === true}
													arrival={
														arriving.size > 0 &&
														descriptor.recordIds.some((id) =>
															arriving.has(id),
														) &&
														firstFact.representation !== "inline"
													}
													fromHeight={fromHeight}
													fromFirstHeight={fromFirstHeight}
													layout={scrollLayout}
													extents={slotExtents.current}
													onSlotElement={registerSlotElement}
												>
													{slot.indices.flatMap((index) =>
														renderEntry(chatEntries[index]),
													)}
												</UnifiedTranscriptSlot>
											);
										})}
									</div>
								</CanvasPaneProvider>
							</TranscriptViewStateContext.Provider>
						)}

						{/*
						 * THE FOOT SLOT IS ONE RESERVED BOX PER TAIL ROW, IN EVERY STATE.
						 *
						 * "Sometimes the whole conversation including the leading edge shifts up
						 * even though we're now in the scroll phase" (operator, 2026-09-27) and
						 * "the checking for new messages motif isn't properly spaced ... doesn't
						 * jitter in place ... jitters against the very bottom" (operator, 2026-12-27).
						 *
						 * Geometry: `GAP[footGap]` top margin (`mt-3` = 12px item tier below a bar or
						 * assistant prose, `mt-8` = 32px turn tier below a user row, matching the
						 * first activity row's own gap) plus ONE fixed `h-8` (32px) status row below,
						 * with NO negative margin-bottom. The scroller's `pb-4` (16px) stays fully
						 * intact below the slot: caption bottom sits ~7px above the slot's bottom
						 * edge, so the caption has >23px of air to the scroller's bottom edge and
						 * >31px to the composer shelf at default band padding (measured at 1380x872).
						 * Keep `pb-4` constant on the scroller: the local prompt's 75% minimum is
						 * relative to that inner scrollport.
						 *
						 * Why not `-mb-4 h-4 [&_[data-lo-loading-pill]]:leading-4` (#2411): it placed
						 * the caption flush against a tail bar (measured `captionTop - barBottom`
						 * = 0px), ate all of `pb-4` with `-mb-4` so the caption's bottom sat AT or
						 * past the scroller's bottom edge (measured -0.66px, 1.4px above the shelf
						 * in the small view), squeezed the `text-meta` pill's 17.94px line box into
						 * 16px `leading-4`, and still swapped to `mt-3 min-h-8` on `footWorking`
						 * dips — a 44px outer-flow lurch of the bar and caption (measured 44px
						 * max frame-to-frame `|Δtop|` over 4s while `stale` never cleared).
						 * The reserve's no-shift-on-refresh goal still holds: the slot's box is
						 * identical while idle, held, revalidating and working, so fast refreshes
						 * change nothing and slow ones only change contents inside the 32px row.
						 *
						 * Why `LiveTodoFoot` sits OUTSIDE the status row in normal flow (no
						 * `justify-center` on the outer column): its portal host and the `atFoot`
						 * anchor are `display: contents`, so when the live plan's list lands in the
						 * foot its `<section>` is a direct flex item here. A fixed-height
						 * `justify-center` box centred that variable-height list WITH the caption,
						 * re-centring the caption on every list change and overlapping neighbours.
						 * Normal column flow puts todos above a `h-8 shrink-0` status row so the
						 * caption's 32px seat never shares shrink or centring with the list.
						 *
						 * Withheld on the same terms as the older-history slot: it belongs to a
						 * CONVERSATION with rows (`!missing && !holdFiltering`), not to a turn.
						 */}
						{transcript.records.length > 0 && !missing && !holdFiltering && (
							<div
								data-lo-transcript-foot={true}
								className={cn(
									GAP[footGap][isSmallView ? 1 : 0],
									"flex shrink-0 flex-col text-body-sm [overflow-anchor:none]",
								)}
							>
								{todos.current && (
									<LiveTodoFoot
										key={JSON.stringify([
											foldKey,
											transcript.viewEpoch,
											todos.current.owner,
										])}
										view={todos.current}
										barKey={
											activityBar?.kind === "bar"
												? activityBar.segment.key
												: null
										}
										layout={scrollLayout}
										onHandoff={rememberTodoPress}
									/>
								)}
								{/* The agent can be working while this view is catching up. Keep
								    both statements in the reserved row, never in the message flow.
								    A trace bar owns its activity above this slot; only a separate
								    working line needs to share the width. */}
								<div className="flex h-8 min-w-0 shrink-0 items-center gap-2">
									{footWorking && (
										<WorkingLine
											className="flex-1"
											activity={footWorking.activity}
											phase={footWorking.phase}
											prose={prose}
											startedAt={footWorking.startedAt}
											clock={footWorking.clock}
											enter={
												paneIsLive &&
												motionFeedReady &&
												ledger.feedReady &&
												workingLinePainted.current.session === foldKey &&
												workingLinePainted.current.epoch ===
													transcript.viewEpoch &&
												workingLinePainted.current.painted
											}
										/>
									)}
									{showStaleCaption && (
										<div
											data-lo-stale-caption={true}
											className={
												footWorking
													? "max-w-1/2 shrink-0 @max-[481px]/chatcol:[&_[data-lo-loading-pill]]:sr-only"
													: "min-w-0 shrink-0"
											}
										>
											<ConversationLoadingIndicator
												variant={
													remote && !hydrationProven ? "remote" : "revalidating"
												}
											/>
										</div>
									)}
								</div>
							</div>
						)}

						{/*
						 * NO GATE HERE. The pending question used to render as this list's
						 * last item; it is DOCKED above the composer now (chat redesign §F1,
						 * `trace/question-dock.tsx`), because an inline card is off-screen on a
						 * long turn and the question is the one thing the agent is blocked on.
						 * `gate` is still read above, by the working line: a pending question
						 * outranks the wait line, and that decision is the pane's.
						 */}

						{/* THE PARTIAL SELECTION'S OWN CONTROL. The shared toolbar, mounted
						 * once for the whole column: a selection can span rows, and a
						 * per-row mount would put one strip per row the drag touched. It
						 * floats over the text (absolute, zero flow height), offers Copy
						 * and Speak, and deliberately no Reply - the transcript's own
						 * composer is where a reply belongs, and the quote toolkit above
						 * already raises that one from a selection. */}
						<TextSelectionControls
							targetRef={contentRef}
							scrollableContainerRef={containerRef}
							showCopy
							showSpeech={Boolean(conversationId)}
							showReply={false}
							agentId={conversationId}
							conversationId={conversationId}
						/>

						{/* No empty state here. The composer already owns it: it renders
				    "What can I help you with today?" with the suggestion grid on
				    the same condition, so a cold conversation used to show a line
				    saying it was empty directly above a block inviting you to
				    start it -- two empty states for one empty state (design D6).
				    The composer's version wins because it offers the action; this
				    one only described the situation. */}
					</div>
				</div>
			</div>
			{composeCard && (
				<InlineReplyNavigation
					key={conversation}
					records={shownRecords}
					containerRef={containerRef}
					onReveal={jumpToSearchHit}
				/>
			)}
			{/*
			 * The in-thread search overlay (`⌘F`), mounted HERE rather than in the
			 * scroller: it floats over the transcript and must not scroll with it,
			 * and it must not be clipped by the scroller's own `overflow: auto` — a
			 * sibling of the scroller inside the (now `relative`) column is both.
			 *
			 * It takes the scroller's own ref as its reveal root, so a hit navigates
			 * THIS transcript: a second transcript on the same screen (the run panel's
			 * child reader) is a different mount with a different ref, and it renders
			 * no overlay of its own — `sessionId` is null on a draft, so the chord
			 * has nothing to search and the panel is absent rather than empty.
			 */}
			{sessionId !== null && (
				<ThreadSearchOverlay
					sessionId={sessionId}
					containerRef={containerRef}
					onReveal={jumpToSearchHit}
				/>
			)}
		</div>
	);
	/*
	 * THE FLAG LINES' DATA AND IN-VIEW READER are provided around the whole
	 * column (notifications contract § 6.4): one read of this conversation's
	 * items and one input listener per transcript, not per row. Without
	 * `features.notifications` the provider supplies nothing and every row
	 * renders exactly as before.
	 */
	return (
		<FlagLinesProvider sessionId={sessionId}>
			<InlineUiProvider
				conversation={conversation}
				onComposeReply={composeCard}
				providerLoginEnabled={providerLoginEnabled}
			>
				<ChecklistContext.Provider value={checklist}>
					<ToolFileCanvas.Provider value={toolCanvas}>
						{transcriptColumn}
					</ToolFileCanvas.Provider>
				</ChecklistContext.Provider>
			</InlineUiProvider>
		</FlagLinesProvider>
	);
};
