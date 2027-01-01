import {
	type AsideAdoptArm,
	adoptAside,
	asideAdoptChord,
	asideAdoptChordStep,
	asideAdoptConfirm,
	asideAdoptReady,
	closeAside,
} from "@features/chat/aside";
import {
	approvalAnswerValue,
	composerFocusIsOurs,
	shouldTabIntoAnswerOptions,
} from "@features/chat/ask-answer";
import { COMPOSER_ASK_DIGIT_HOLD_ATTR } from "@features/chat/ask-digit-hold";
import type { SecretFillOutcome } from "@features/chat/ask-queue";
import type {
	ChatSendOptions,
	ComposeInlineReply,
} from "@features/chat/canonical/inline-ui-context";
import {
	sendAdmittedForSession,
	sendUnsettledForSession,
} from "@features/chat/canonical/working-line-model";
import {
	CHAT_COLUMN_CONTAINER,
	CHAT_COLUMN_INSET,
	CHAT_MEASURE,
} from "@features/chat/chat-measure";
import { chatRegionLabel } from "@features/chat/chat-regions";
import { AttachmentsPreview } from "@features/chat/components/attachments-preview";
import { AudioRecordingIndicator } from "@features/chat/components/audio-recording-indicator";
/*
 * The composer's inline credential capture (design §1-§9). The pure module owns
 * every rule the gesture rests on — the arm predicate, the mask, the positional
 * mirror, the marker grammar, the citation rewrite — and this file only routes
 * keystrokes, pastes and the submit seam into it. See `credential-capture.ts`
 * for why that split is the point rather than tidiness.
 */
import {
	CREDENTIAL_TOKEN,
	CREDENTIAL_WORDS,
	type CancelledToken,
	type Capture,
	type CredentialFate,
	type CredentialPayload,
	IDLE_CAPTURE,
	MASK_CELL,
	type UnredactedDisclosure,
	applyDomEdit,
	armSpan,
	cancelTypedCredential,
	capturePasted,
	charsOf,
	citedPayloads,
	clearCitedCredential,
	clearedToastLine,
	credentialClearUndoLabel,
	credentialDiscardedNotice,
	credentialEmptySpanDraftNotice,
	credentialEmptySpanNotice,
	credentialEscapeHeldNotice,
	credentialNamesFrom,
	credentialTypingNotice,
	escapeHolds,
	holdsCancelledToken,
	isArmed,
	isTyping,
	looksLikeSecret,
	mintTypedCredential,
	noticeLineFor,
	pastedCredentialRun,
	restoreClearedCredential,
	standsAsToken,
	storedNotice,
	substituteCredentials,
	syncCapture,
	typeIntoCapture,
	unbackedMarkers,
	unconfirmedNotice,
	unredactedBuffer,
	unredactedNotice,
	unredactedOverBuffer,
	unstoredNotice,
} from "@features/chat/components/credential-capture";
import {
	ASK_OPTIONS_SELECTOR,
	COMPOSER_TEXTAREA_SELECTOR,
	REPLY_CHIP_REMOVE_SELECTOR,
	registerComposerFocus,
	registerComposerQuoteInserter,
} from "@features/chat/composer-field";
import type { DeliveryMode as ComposerDeliveryMode } from "@features/chat/composer-send-key";
import { sendChordBindings, sendKeyOf } from "@features/chat/composer-send-key";
import {
	type SendRecordingPhase,
	dictatedSendCheck,
	dictatedWouldAnswerGate,
	pauseSlotRole,
	sendRecordingNext,
	slotARole,
	slotBRole,
	slotCRole,
} from "@features/chat/composer-slots";
import type {
	DraftPickerDestination,
	DraftResolution,
} from "@features/chat/draft-selection";
import { useRoleGuard } from "@features/chat/hooks/use-role-guard";
import { MISSING_SESSION_NOTICE_ID } from "@features/chat/missing-session-notice";
import { moveUnavailableReason } from "@features/chat/move-session";
import { connectProviderForSelector } from "@features/chat/pickers/model-catalogue-listing";
import {
	destinationNeedsSession,
	draftStageForSource,
} from "@features/chat/pickers/picker-registry";
import type { SessionAskFrame } from "@features/chat/session-asks";
import { ApprovalModePicker } from "@features/chat/session-status/approval-mode";
import {
	bandYieldsToRadientIssue,
	composerModelAccessReading,
	modelAccessIsInformational,
	modelAccessOwnsRadientStatus,
	radientCalloutOwnsTheSignIn,
} from "@features/chat/session-status/session-model";
import { SessionModelAccessBand } from "@features/chat/session-status/session-model-access";
import {
	SessionStatusStrip,
	type SessionStatusStripProps,
} from "@features/chat/session-status/session-status-strip";
import {
	SettingsIntentChips,
	type SettingsIntentsBand,
} from "@features/chat/session-status/settings-intent-chips";
import type { Message } from "@features/chat/types/message";
import type { ChatDictation } from "@features/chat/use-chat-dictation";
import {
	isImageRefsSupported,
	stageImagePreviewUpload,
	stagedImagePreviewPromise,
} from "@features/chat/utils/attachment-encode";
import { CONFIG_QUERY_KEY } from "@features/providers/use-provider-status";
import { cloudImagesDisabledReason } from "@features/remote-compute/cloud-compute-model";
import { CloudWorkspaceMenu } from "@features/remote-compute/cloud-workspace-menu";
import { useVoiceCapability } from "@features/voice/use-voice-status";
import {
	ComposerVoiceButton,
	VoiceComposerStrip,
	dictationOffReason,
	voiceSessionTitle,
} from "@features/voice/voice-composer";
import { useVoiceStore } from "@features/voice/voice-store";
import {
	DesktopControlError,
	desktopRequestTimeoutMs,
	desktopResult,
} from "@shared/api/local-operator/desktop-api";
import { TranscriptionApi } from "@shared/api/local-operator/transcription-api";
import {
	emptyTranscriptionMessage,
	retakeOfferFor,
	transcriptionFailureMessage,
} from "@shared/api/local-operator/transcription-failure";
import type {
	AgentDetails,
	ConfigResponse,
	RadientTranscriptionResponseData,
} from "@shared/api/local-operator/types";
import { cloudUpstreamSessionId } from "@shared/cloud-types";
import { ErrorBoundary } from "@shared/components/common/error-boundary";
import { Spinner } from "@shared/components/common/spinner";
import { DictationTakeRow } from "@shared/components/composer/dictation-take-row";
import { LongTranscriptCard } from "@shared/components/composer/long-transcript-card";
import { desktopHistoryKeepsFocus } from "@shared/components/navigation/desktop-navigation-focus";
import { Button, Tooltip } from "@shared/components/ui";
import { apiConfig } from "@shared/config/api-config";
import {
	COMPOSER_PLACEHOLDER,
	type SendOutcome,
	composerPlaceholder,
	isOffRecordAsk,
	joinTranscript,
	settleOffRecordPayload,
	useMessageInput,
} from "@shared/hooks/use-message-input";
import { useOptionalQueryClient } from "@shared/hooks/use-optional-query-client";
import { useRadientSessionIssue } from "@shared/hooks/use-radient-session-issue";
import { useRecordingShortcutLabel } from "@shared/hooks/use-recording-shortcut";
import {
	SpeechToTextPriority,
	getVoiceLockConfig,
	hasHydratedVoiceLockConfig,
	refreshPushToTalkBinding,
	resolvePushToTalkBinding,
	setDictationActive,
	useSpeechToTextManager,
} from "@shared/hooks/use-speech-to-text-manager";
import { type WithoutParams, isolateLtr, t, translateRaw } from "@shared/i18n";
import { ShortcutText } from "@shared/i18n/shortcut-text";
import { useI18nLocale } from "@shared/i18n/use-locale";
import {
	LongDictationController,
	type LongDictationFinishResult,
	createDesktopLongDictationTransport,
	shouldCollapseLongTranscript,
} from "@shared/lib/long-dictation";
import {
	type RadientSpeechBlock,
	speechUnavailableReason,
} from "@shared/lib/speech-gate";
import { cn } from "@shared/lib/utils";
import {
	VOICE_LOCK_AUDIO_CONSTRAINTS,
	type VoiceLockNotice,
	evaluateTranscriptionVoiceLock,
	waitForWarningPaint,
} from "@shared/lib/voice-lock-dictation";
import { useAsideStore } from "@shared/store/aside-store";
import {
	SEND_FAILURE_COPY,
	buildSendPayload,
	clearLabel,
	retryLabel,
} from "@shared/store/canonical-sessions-store";
import {
	remoteOwnedId,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import {
	type Attachment,
	type Reply,
	flushComposerDraftPersist,
	useConversationInputStore,
	withAttachmentIntake,
} from "@shared/store/conversation-input-store";
import { intentOverride } from "@shared/store/settings-intents";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import { pasteInsertsOnlyFileNames } from "@shared/utils/paste-utils";
import { normalizePath } from "@shared/utils/path-utils";
import {
	dismissToast,
	showErrorToast,
	showInfoToast,
	showSuccessToast,
	showWarningToast,
} from "@shared/utils/toast-manager";
import { useQuery } from "@tanstack/react-query";
import {
	ArrowUp,
	Check,
	CircleAlert,
	Mic,
	Pause,
	Play,
	Plus,
	Square,
	X,
} from "lucide-react";
import {
	forwardRef,
	memo,
	useCallback,
	useEffect,
	useId,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type {
	ClipboardEvent,
	DragEvent,
	FormEvent,
	KeyboardEvent,
	PointerEvent,
	ReactNode,
} from "react";
import { v4 as uuidv4 } from "uuid";
import { cloudPrepareText } from "../../../../../shared/desktop-contract";
import type {
	CanonicalFrontendState,
	CanonicalModel,
} from "../../../../../shared/desktop-session-contract";
import { recordingHintParts } from "../../../../../shared/recording-shortcut";
import { useInlineComposerReply } from "./inline-composer-reply";
import {
	attachTextareaFontLoadRefit,
	fitGatedBox,
	measureTextareaAutosize,
	syncGatedPlaceholderFit,
} from "./textarea-autosize";

// Chromium can fit both drafts and placeholders at layout precision. Reading
// scrollHeight and writing it back loses the fractional part of a line (e.g.
// 34.398px becomes 34px), enough for a scrollbar even when the integer
// scrollHeight and clientHeight agree. Never mix the two sizing paths.
const NATIVE_TEXTAREA_SIZING = globalThis.CSS?.supports?.(
	"field-sizing",
	"content",
);

/**
 * The capture's words, in the shape the planner takes them.
 *
 * Built ONCE, at module scope, because the words must not be written a second
 * time here: `credential-capture.ts` owns the spellings its token is armed with,
 * and this is that vocabulary handed to `planSlashSubmission` unchanged. See
 * that argument's `commandLockedWords` for what the planner does with it, and
 * the capture module for why the words are its to declare.
 */
const CREDENTIAL_LOCKED_WORDS: ReadonlySet<string> = new Set(CREDENTIAL_WORDS);

/**
 * Whether this platform spells its shortcuts with the command key.
 *
 * Module scope because the fact cannot change while the app runs, and because the
 * sentence that PROMISES the key (`lockedCommandNote`, a constant) and the handler
 * that LISTENS for it have to agree on one label. `navigator.platform` rather than
 * the main process's answer, which is the shape `chat-header.tsx` and
 * `chat-sidebar.tsx` already take for their own shortcut labels.
 */
const IS_MAC = navigator.platform.toUpperCase().indexOf("MAC") >= 0;

/**
 * The id the capture's notice carries, so the field it describes can name it.
 *
 * One composer per pane and one notice per composer, so a constant is enough;
 * it is a constant rather than a prop because the relationship is between two
 * elements of THIS component and nothing outside it should need to know.
 */
const CREDENTIAL_NOTICE_ID = "composer-credential-notice";

/**
 * The composer's OWN sentence for the secret closure, and the id its element
 * carries so the field can be described by it.
 *
 * The closure's explanation used to be the PLACEHOLDER alone ("Answer the
 * secret request above"), and a placeholder paints only while the box is
 * EMPTY - so the reader most likely to need the reason, the one whose box
 * holds their own words, got a dimmed box and no words at all (UX round 1,
 * U2). This is that explanation, in the `<output>` register above the box the
 * capture's own sentence uses, rendered only while the box holds a draft (the
 * empty case is the placeholder's, and two sentences saying one thing would be
 * noise). `aria-describedby` names it while it renders, for the reason
 * `MISSING_SESSION_NOTICE_ID` exists: a control that refuses input is the one
 * whose own reason a reader cannot otherwise reach.
 *
 * IT SAYS `asks panel`, NOT `above`, for the same reason the placeholder does
 * (UX round 1, U2): the masked field is on the ask surface, and with the queued
 * ask lane that surface is the right slot's drawer rather than something sat over
 * this box.
 */
const SECRET_CLOSURE_NOTICE_ID = "composer-secret-closure-notice";

/**
 * The QUEUED secret ask's notice, and the confirm a password-shaped send opens.
 *
 * THE NOTICE IS A SENTENCE AND A DOOR, not a refusal: the box stays usable and
 * this line is how the user learns the secret has its own field (the operator's
 * ask, `a-9e0c`; `askComposerHoldsSecret` records the decision). It renders
 * whether the box is empty or not -- unlike the closure notice above, whose
 * empty case the placeholder covers -- because this is not a refusal's reason
 * but the standing state of the conversation.
 *
 * THE CONFIRM IS THE ONE REMAINING COVER FOR THE HAZARD THE LOCK USED TO COVER:
 * a credential typed into a chat box and sent as a message. It names the three
 * outcomes, and `Put in secret field` is the default because that is what the
 * user almost certainly meant.
 */
const SECRET_ASK_NOTICE_ID = "composer-secret-ask-notice";
/**
 * The sentence a press that did not land leaves behind (agent review round 1,
 * M1). Its own id beside the notice's, because it says the opposite thing: the
 * notice is "the agent is asking", this is "your value did not go there".
 */
const SECRET_ASK_REFUSAL_ID = "composer-secret-ask-refusal";
const SECRET_CONFIRM_ID = "composer-secret-confirm";
const SECRET_CONFIRM_MESSAGE_ID = "composer-secret-confirm-message";

/**
 * The id the mention layer's description carries, so the field can name it.
 *
 * The chip's own states are carried by a FILL, and a fill is `aria-hidden`
 * decoration: the field's value is the literal text, which is the right
 * announcement for the reference itself but says nothing about a reference the
 * agent will ask before reading. This sentence is the one channel that reaches
 * every user without adding visual noise, which is the shape UX round 1's U7
 * asked for.
 */
const MENTION_OUTSIDE_NOTICE_ID = "composer-mention-outside-notice";

/**
 * THE HOST'S BLOCKED-REASON SENTENCE'S ID (agent review round 4, NIT-1).
 *
 * That sentence reaches the box as a PLACEHOLDER, and a placeholder is announced
 * only while the control is EMPTY — so a reader who arrives with a draft in the
 * box and meets a refused one had the reason visually (the band node added for
 * the F4 finding) and nothing programmatic. This names the band node, and the
 * box's `aria-describedby` joins it while — and ONLY while — that node renders,
 * so the empty-box state and every host that passes no `hostNotice` (chat) are
 * exactly as they were.
 */
const HOST_BLOCKED_REASON_ID = "composer-host-blocked-reason";

/**
 * The id the delivery remedies' hint carries, so the field it describes can
 * name it (UX round 1, U3).
 *
 * WHAT IT DESCRIBES, AND WHY A HINT RATHER THAN A CONTROL. A post-paint
 * failure's `Send again` / `Edit` controls sit in the transcript ABOVE this
 * box, which precedes the composer in DOM order: a keyboard reader sitting in
 * the box reaches them with Shift+Tab, and nothing on screen says so - the
 * round measured forward Tab leaving the chat for the sidebar rail. A forward
 * path cannot be added without moving the controls out of the reading order
 * that puts them under the message they repair, and capturing Tab in a textarea
 * to redirect it is the kind of focus trap that breaks the platform's contract,
 * so the hint is the honest half of that trade: one sentence, present only
 * while the line it speaks about is on screen.
 */
const DELIVERY_REMEDIES_HINT_ID = "composer-delivery-remedies-hint";
import { sampleSuggestions } from "@features/chat/components/composer-suggestions";
import { ComposerTipRow } from "@features/chat/components/composer-tip";
import { CredentialChipLayer } from "@features/chat/components/credential-chip-layer";
import {
	CredentialOverlay,
	composerTextBox,
} from "@features/chat/components/credential-overlay";
import { QuoteChipLayer } from "@features/chat/components/quote-chip-layer";
import {
	QUOTE_CLIPBOARD_MIME,
	QUOTE_DRAG_MIME,
	type QuoteSpan,
	type SelectionDirection,
	type TrackedSelection,
	buildQuotePlaceholders,
	findQuoteSpans,
	insertQuoteAt,
	maskQuoteMarkers,
	moveQuoteSpan,
	nextQuoteIndex,
	pruneOrphanedInlineReplies,
	quoteArrowTarget,
	quoteDeleteSpan,
	quoteShiftArrowTarget,
	reconcileQuoteEdit,
	remapConflictingQuoteIndices,
	rememberQuoteGraveyard,
	removeQuoteSpan,
	restoreQuotePlaceholders,
	resurrectQuotesFromGraveyard,
	snapQuoteSelection,
	stripQuoteMarkers,
} from "@features/chat/components/quote-composer";
import { QuoteOverlay } from "@features/chat/components/quote-overlay";
import {
	SendBlockedLine,
	useLocalSelection,
} from "@features/chat/components/send-recovery-action";
/*
 * The pre-emptive quota notice (design §6): its own line beside the connect
 * line above, on the empty band only. Imported like the connect card next
 * door, and the module documents its own lift discipline.
 */
import { QuotaNoticeLine } from "@features/chat/quota-notice/quota-notice-line";
import { sendBlockFor } from "@features/chat/send-recovery";
import { ConnectProviderCard } from "@features/providers/connect-provider-card";
import {
	NO_PROVIDER_NOTICE,
	useConnectProviderStore,
} from "@features/providers/connect-provider-store";

import { AsidePanel } from "@features/chat/components/aside-panel";
/*
 * The `@` mention layer: the tokenizer, the list over the field, and the chip
 * layer that draws behind the field's own glyphs. Three modules rather than one
 * because each has a different owner — the grammar is a port of the harness's,
 * the list is a popup, and the chip is a drawing — and because the grammar and
 * the ranking are bundled and executed by `scripts/at-mentions.test.mjs`, which a
 * component module cannot be.
 */
import { atDeleteSpan } from "@features/chat/components/at-contract";
import { AtMentionOverlay } from "@features/chat/components/at-mention-overlay";
import {
	AtSuggestionsPopup,
	handleAtKeyDown,
	useAtPicker,
} from "@features/chat/components/at-picker";
import type { AtRow } from "@features/chat/components/at-rank";
import { atPickerToken, atReference } from "@features/chat/components/at-token";
import {
	ComposerHighlight,
	highlightPaints,
} from "@features/chat/components/composer-highlight";
import {
	DirectoryIndicator,
	type DirectoryIndicatorHandle,
	type DirectoryWritePath,
} from "@features/chat/components/directory-indicator";
import { MeasuredSuggestionStack } from "@features/chat/components/measured-suggestion-stack";
import { RadientSessionIssueCallout } from "@features/chat/components/radient-session-issue";
import { ReplyPreview } from "@features/chat/components/reply-preview";
import { ScrollToBottomButton } from "@features/chat/components/scroll-to-bottom-button";
/*
 * The `$` layer, beside the `@` layer above and for the same reasons: the
 * grammar and the expansion are separate owners (`skill-invocation.ts` is the
 * port of `invoke.py`, `skill-list` reads the catalogue), and both are bundled
 * and executed by `scripts/skill-list.test.mjs` / `skill-invocation.test.mjs`,
 * which component modules cannot be.
 */
import { skillCompletionFor } from "@features/chat/components/skill-completion";
import { skillHighlightRuns } from "@features/chat/components/skill-highlight";
import {
	planSkillMentions,
	readPlannedSkillBodies,
	renderSkillBlock,
} from "@features/chat/components/skill-invocation";
import {
	type SkillCatalogRow,
	SkillSuggestionsPopup,
	handleSkillKeyDown,
	readSkillBody,
	useSkillCompletion,
} from "@features/chat/components/skill-picker";
import { shouldRunArgumentAction } from "@features/chat/components/slash-argument-rows";
import {
	type CompletionRow,
	SlashSuggestionsPopup,
	handleSlashKeyDown,
	useSlashCompletion,
} from "@features/chat/components/slash-commands";
import { completionFor } from "@features/chat/components/slash-completion";
/*
 * `extensionFor` comes from the CONTRACT module rather than from the popup
 * component: the ambiguous Enter's splice is a pure function of the draft, the
 * caret and the word span, and living there is what lets
 * `scripts/slash-contract.test.mjs` bundle and execute the shipped function.
 */
import {
	entitySessionId,
	extensionFor,
	lockedCommandNote,
	lockedRunUndoCap,
	pickArmsCommand,
	pointerPickRuns,
	reassembledNote,
	stagedNote,
} from "@features/chat/components/slash-contract";
/*
 * `SlashDispatchOutcome` is imported as a TYPE only: the composer hands a
 * spliced command line to the page's dispatcher and must know whether it ran to
 * decide what the box holds afterwards, but it must not own any part of how the
 * command runs.
 */
import type { SlashDispatchOutcome } from "@features/chat/components/slash-dispatch";
import {
	runsMatchingPlan,
	slashHighlightRuns,
} from "@features/chat/components/slash-highlight";
import {
	planSlashArming,
	planSlashSubmission,
} from "@features/chat/components/slash-submit";
import type {
	SlashCommandInvocation,
	SlashSubmissionPlan,
} from "@features/chat/components/slash-submit";
/*
 * `replaceSpan` is the ONE splice this app performs on a token, and the atomic
 * mention delete uses it rather than writing a second one: its separator rule is
 * already worked out for both directions (`slash-token.ts:262-308`), and reusing
 * it is what keeps the inline slash gesture and the mention delete from
 * disagreeing about what "remove a token" means.
 */
import {
	pyTrim,
	replaceSpan,
	slashArgumentContext,
	slashContext,
	slashTokenSpan,
} from "@features/chat/components/slash-token";
import { WaveformAnimation } from "@features/chat/components/waveform-animation";
/*
 * The `$` INK, a pure builder beside the slash one and merged below the plan
 * gate rather than inside it (`skill-highlight.ts` states the gates).
 */
import {
	type DeliverOutcome,
	dictatedSends,
	useDictatedSendStore,
} from "@features/chat/dictated-send";
import { useAtResolution } from "@features/chat/hooks/use-at-resolution";
import {
	activeModelForDefault,
	writeModelDefaultSettings,
} from "@features/chat/pickers/model-default-settings";
import {
	type ScrollToBottomStore,
	useScrollToBottomSnapshot,
} from "@shared/hooks/use-scroll-to-bottom";
import { isNonTunnelCalloutRelevant } from "../../../../../shared/radient-org-mfa";
import { NewChatHorizon } from "./new-chat-horizon";

/**
 * A send that did not land, described for the composer that owns its text.
 *
 * Exported because the type is the contract between the page that KNOWS why a
 * send failed and the composer that shows it; `chat-content` only forwards it.
 */
export type ComposerSendError = {
	/**
	 * The sentence. One, and never a paragraph: what happened, and what to do if
	 * that is not already obvious from the controls beside it.
	 */
	message?: string;
	/**
	 * App-owned notices with no interpolation retain their key across page
	 * memoization. Backend error sentences still use `message`; translating a
	 * key here lets the locale subscription invalidate the consumer, not the
	 * transcript-scale producer. Parameterized notices need a typed params
	 * contract rather than storing a pre-rendered sentence.
	 */
	messageKey?: WithoutParams;
	/**
	 * The failure's code, for the surfaces that read one (the ask-answer report,
	 * the draft row's own copy). Nothing in this file branches on it any more -
	 * the decisions it used to make are taken where the failure is classified.
	 */
	code?: string;
	/**
	 * Display-only provenance: this notice was classified as part of a server-update
	 * episode (`isServerUpdatingError`). The composer itself ignores it; the pane's
	 * visibility selector uses it to yield to the update strip/banner rather than
	 * stacking a second red alert.
	 */
	updating?: boolean;
	/**
	 * Whether the notice offers `Retry`.
	 *
	 * Decided by `sendFailureCopy` from the failure itself: a press that the app
	 * would refuse again (an unreadable file, a slash-prefixed draft, a store that
	 * cannot write) is not offered as a remedy, and neither is one the far side
	 * cannot take (a conversation that is gone, a pairing state).
	 */
	retry?: boolean;
	/**
	 * The muted register: a statement of fact rather than a failure. The send lock
	 * ("Your last message is still sending.") and the late delivery notice ("Your
	 * earlier message was delivered.") are the two, and neither is a failure -
	 * nothing was lost and there is nothing to repair.
	 */
	muted?: boolean;
	/**
	 * Whether this line is ANNOUNCED rather than asserted (review round 2, NIT).
	 *
	 * `muted` is about ink and weight; this is about the screen reader. The muted
	 * register holds two quite different events: the send lock, which answers a press
	 * the user just made (assertive - what they do next depends on it), and the late
	 * delivery, which is the app catching up with a message that arrived on its own
	 * (polite). Rendering both inside the failure's `role="alert"` region made a
	 * reader interrupt itself to say the message that had just been delivered had not
	 * been sent - and re-announce the failure it replaced.
	 */
	polite?: boolean;
	/**
	 * The extra remedies a specific refusal owns - choosing an agent for an
	 * unresolved attachment, the agents page for an unreachable registry. They sit
	 * beside Retry and Clear rather than replacing them.
	 */
	actions?: { label: string; onClick: () => void }[];
	/** Retry: the composer's own Send, so the two can never disagree. */
	onRetry?: () => void;
	/** Clear: empty the box, the chips and the quotes, and drop the claim. */
	onClear?: () => void;
	onDismiss?: () => void;
};

/**
 * The absent `recordingProbe`, as the state it reads: no Radient credential
 * answered, and not because the probe could not be asked. One instance rather
 * than a fresh object, so the default cannot churn an identity; the fail-closed
 * direction is stated once (see `recordingProbe` on the props). The block is
 * the NEUTRAL class rather than the sign-in one (design round 2, D7): a host
 * that passed no probe has no read behind the block at all, so the copy must
 * not claim an ANSWER the way the sign-in sentence does — "could not be
 * checked" is the literal truth about a probe that was never passed, and the
 * sign-in sentence stays an answered read's alone (the invariant D1 and D6
 * state).
 */
const EMPTY_RECORDING_PROBE: {
	canUseRadientSpeech: boolean;
	speechBlock: RadientSpeechBlock;
} = { canUseRadientSpeech: false, speechBlock: "could-not-check" };

/**
 * Props for the MessageInput component
 */
export type MessageInputProps = {
	inlineReplyRef?: React.Ref<ComposeInlineReply>;
	/**
	 * Sizes for the staged attachment chips, by path. Nothing in the app sets it:
	 * the live composer's cards probe `probeFiles`, and this exists for the
	 * Storybook frames, where there is no preload bridge to probe with.
	 */
	attachmentByteSizes?: Readonly<Record<string, number>>;
	onSendMessage: (
		content: string,
		attachments: string[],
		/**
		 * Called when the send's optimistic echo reaches a transcript, i.e. when the
		 * text is on screen. Threaded through to `admitChatDraft`; a host with no
		 * echo to wait on (the legacy chat path) may ignore it.
		 *
		 * Read it as "the echo is in a transcript now", not as "your box was
		 * cleared": on the New-chat path the drain delivers it to the composer the
		 * identity flip has already unmounted, while the visible panel paints the
		 * echo in its first state. See `use-message-input.ts` (round 7, F1).
		 */
		onEchoPainted?: () => void,
		/*
		 * What the user actually TYPED, before `buildSendPayload` wraps it in any
		 * staged `<reply-to>` prefix.
		 *
		 * Only the pending-gate answer path reads it, and it exists because that
		 * path must decide whether the composer holds an option ordinal. With a
		 * reply staged, `content` is `"<reply-to>…</reply-to>\n2"`, which is not a
		 * bare ordinal — so the resolver passed it through and the owner received
		 * the whole wrapped string as the answer value (code review round 1,
		 * MAJOR). Passing the typed text beside the payload keeps that decision
		 * independent of how the payload is composed, instead of teaching the
		 * resolver to parse a prefix format it would then have to track forever.
		 */
		typed?: string,
		/**
		 * Called once the session the send is about to use EXISTS and before the
		 * message is admitted, and the only window in which the credential capture
		 * can store into a conversation that send is creating. See
		 * `admitChatDraft`'s `beforeAdmission` for the whole argument; a host that
		 * cannot offer the window simply ignores it, and the composer then keeps
		 * the pre-seam behaviour (an honest not-stored citation).
		 */
		beforeAdmission?: (sessionId: string) => Promise<string | undefined>,
		/**
		 * HOW THIS MESSAGE WAS PRODUCED (arch §4.2): `typed`, `dictated`, or
		 * `mixed` since the composer's box last emptied. Carriage only - no surface
		 * renders it - and the page gates it behind `features.input_mode` so a
		 * harness that cannot carry it receives the legacy body.
		 */
		inputMode?: "typed" | "dictated" | "mixed",
		/**
		 * PER-CALL OPTIONS FOR A SEND THAT IS NOT THE USER'S PRESS IN THIS PANE (bug
		 * 2). `originBound` says the send belongs to the conversation it started in
		 * and must be posted there even though another pane is on screen; only the
		 * chat page acts on it (`chat-page.tsx`'s `send`). Absent - and every other
		 * caller leaves it absent - the send is the press it always was.
		 */
		options?: ChatSendOptions,
		/**
		 * Which delivery mode the press selects, when the press was a bound send
		 * chord; `null` for plain Enter and for every non-key door (the Send
		 * button, a retry). The page resolves it against the `delivery.busy_default`
		 * default and the `features.busy_delivery` gate; this composer only
		 * reports what the press was.
		 */
		delivery?: ComposerDeliveryMode | null,
	) => SendOutcome | Promise<SendOutcome>;
	isLoading: boolean;
	/**
	 * THIS HOST APPLIES THE `beforeAdmission` SEAM'S ANSWER - so the composer may
	 * hand it work that has to happen AFTER the message is on screen.
	 *
	 * The `$skill` bodies are the case: reading them is one daemon catalogue scan
	 * per name (measured p50 67 ms, max 80 ms, n=15), and awaiting them before the
	 * press reaches `onSendMessage` is what put a partial-second gap between Enter
	 * and the bubble on exactly the messages that named skills. With this flag the
	 * composer sends the TYPED line at once and the composed payload travels
	 * through the seam instead; without it there is no agreed way back from the
	 * seam to the wire, and the composer keeps the pre-seam behaviour (await the
	 * reads, first argument is the composed payload).
	 *
	 * OFF BY DEFAULT, deliberately: hosts that ignore the fifth argument
	 * (`project-quick-send`, `config-composer`, `library-composer`) would post the
	 * typed line and drop the expansion on the floor, and a `$name` reaching the
	 * model as prose is worse than the wait this flag removes.
	 */
	admissionSeamHonoured?: boolean;
	/**
	 * THIS HOST WILL FINISH A DICTATED SEND IN THE CHAT IT STARTED IN, WHICHEVER
	 * COMPOSER IS MOUNTED WHEN THE WORDS LAND.
	 *
	 * The operator's report: "when it's transcribing after you hit the immediate send
	 * and switch to another session it actually doesn't send it and stores it in the
	 * input box." The press arms a send for `conversationId`; the chat page remounts
	 * its panel per conversation, so a switch after the press destroys the composer
	 * and the effect that would have sent the words from that render never runs.
	 *
	 * WITH THIS FLAG the press registers an intent (`dictated-send.ts`) and the
	 * transcript, whenever it lands, is written into the ORIGIN's draft and posted
	 * through the origin's registered sender - a send bound to a conversation
	 * rather than to a mount. The flag is the host's promise that its
	 * `onSendMessage` honours the seventh argument's `originBound`, which is what
	 * lets the page accept a send for a conversation it is not showing.
	 *
	 * OFF BY DEFAULT, and every host that ignores the seventh argument keeps the
	 * pre-change behaviour byte for byte (`mini-view`, `config-composer`,
	 * `library-composer`, `project-quick-send`, the stories, the rigs): those hosts
	 * would post the words into whatever conversation they ARE on, which is the
	 * defect this flag exists to prevent.
	 */
	dictatedAwayDelivery?: boolean;
	/**
	 * A send this composer made has been admitted and the owner has not answered
	 * it yet.
	 *
	 * Its own prop rather than a reuse of `isLoading`, because the two mean
	 * different things here and only one of them may change what the user can
	 * DO. `isInputDisabled` (below) is `isLoading && currentJobId` and it is what
	 * disables the box and swaps Send for Stop; a canonical turn deliberately
	 * keeps the composer live, because typing during a turn sends it with the
	 * configured default mode, and a
	 * pending gate is answered here. So this one changes the PLACEHOLDER only -
	 * the empty box says why pressing Enter does nothing instead of inviting a
	 * message it will refuse - and it gates no send: a send that would have gone
	 * through before still goes through (QA round 1 verified exactly that for
	 * the disabled Send control, and this prop adds no second gate).
	 */
	awaitingReply?: boolean;
	/**
	 * The resolved default busy-send mode (`delivery.busy_default`), handed
	 * down by the page that reads the settings query. The busy placeholder and
	 * the send hint name what Enter does while the agent works, and under a
	 * queue/both default the old steer sentences were false; absent means
	 * `steer`, today's behaviour.
	 */
	busyDefaultMode?: ComposerDeliveryMode;
	/**
	 * A question is pending and the composer is where it is answered.
	 *
	 * The card above says what is being asked and the reply it expects, and the
	 * box under it said "Ask me for help" - the one place the answer goes was the
	 * one place that did not mention the question (UX round 2, U8). This changes
	 * the PLACEHOLDER only, for the same reason `awaitingReply` does: an
	 * approval is answered by typing into this box, so the box must not invite
	 * something else, and no send is gated by it.
	 */
	awaitingAnswer?: boolean;
	/**
	 * A failed message's own `Send again` / `Edit` controls are on screen in this
	 * pane's transcript, which a keyboard reader in this box reaches with
	 * Shift+Tab (UX round 1, U3).
	 *
	 * The fact lives in the pane ("the row exists in this transcript", computed
	 * once by `ChatContent`) rather than here: a composer mounted alone - a
	 * story, a rig - has no transcript to be described by, and the hint must not
	 * outlive the line it points at.
	 */
	deliveryRemediesReachable?: boolean;
	/**
	 * The composer's hold while this conversation moves between devices (§2.4): a
	 * strip that names the reason the runtime cannot admit anything, composed by the
	 * page that owns the move's own store.
	 *
	 * A NODE RATHER THAN A FLAG, for this file's usual reason and this prop's own:
	 * the hold is about a transfer, which the composer knows nothing about, and a
	 * boolean here would put a device store inside a component whose job is typing.
	 * The page composes it from the same store the chip and the notice read.
	 */
	deviceHold?: React.ReactNode;
	/**
	 * Host chrome that has to live INSIDE this composer's notice band, carrying the
	 * id the box's `aria-describedby` names it by.
	 *
	 * WHY THE HOST DOES NOT RENDER IT ITSELF. The band is inside the composer's own
	 * chrome, immediately outboard of the box, and only a node in there can be the
	 * box's `aria-describedby` target — which is the whole requirement for the
	 * configuration run's standing sentence ("Runs in the background. This does not
	 * appear in your conversation."): a permanent footnote that a screen reader
	 * reaches from the box, never an invitation dressed as a placeholder (design
	 * note §3.3.2, U4; the note's alternative (a), chosen over reusing `deviceHold`
	 * — that prop is a device-move hold, and one prop may not mean two things).
	 *
	 * ONE PROP FOR BOTH HALVES because they are one fact: an id this component
	 * cannot invent and a node the host cannot place are useless apart.
	 */
	hostNotice?: {
		id: string;
		node: React.ReactNode;
		/**
		 * Whether this host chrome REFUSES the box's input, the way `unavailable`
		 * and `secretAnswer` do.
		 *
		 * WHY IT IS PART OF THE SAME PROP. The Agents page has a state of exactly
		 * this shape — a dirty edit elsewhere on the page blocks a new request, and
		 * the reason is a host sentence — and the host already has to supply the
		 * node; a second boolean prop would be the same fact split in two. It joins
		 * `isInputDisabled`, which is the ONE term every writer and submitter on
		 * this composer reads, so typing, paste, dictation, the popups and the
		 * form's own submit are refused together rather than one door at a time.
		 *
		 * THE HOST OWNS THE SENTENCE, deliberately: this component knows nothing
		 * about a page's edit state, and the alternative — borrowing
		 * `unavailable` — renders CHAT's "this conversation is gone" copy and names
		 * a transcript notice that is not on the host's page at all (code review
		 * round 1, m1).
		 */
		blocksInput?: boolean;
		/**
		 * The host's own placeholder for the states this notice describes (D1/D5).
		 *
		 * It is the same fact as `blocksInput` — the host knows why its box is
		 * refusing, or what its own outstanding request means — and it travels in
		 * the same prop so the words and the refusal cannot disagree. `undefined`
		 * leaves the app's own sentences exactly as they are.
		 */
		placeholder?: string;
		/**
		 * The host's `node` already says what `placeholder` says, so the band must not
		 * print it a second time above the node (Agents page UX review round 1, U3).
		 *
		 * WHY IT EXISTS. The band prints `placeholder` as its own meta line when a
		 * refusing box holds text, because a placeholder is not painted on a control
		 * with a value. A host whose node is an interactive status row already carries
		 * the state ("Working on your request", the blocked reason), so that line stacked
		 * a second copy of one fact within 26 px and made the host's block a line taller
		 * only when the box was non-empty. The placeholder ATTRIBUTE is untouched, and
		 * the box's `aria-describedby` drops the band line's id with it, so no reference
		 * dangles. ABSENT MEANS NOTHING CHANGES: no chat mount passes a `hostNotice`.
		 */
		statedByNode?: boolean;
	};
	/**
	 * A pending question takes a SECRET answer, and the composer is not where it
	 * goes.
	 *
	 * A `secret: true` ask is answered from the dock's own masked field
	 * (`trace/question-dock.tsx`), and this prop is what closes the plain
	 * composer route while it waits: the refusal predicate below takes this as a
	 * TERM — the same `isInputDisabled` every other writer and submitter on this
	 * composer already answers to — so typing, paste, dictation, the slash
	 * popup, the suggestion chips and the form's own submit are all refused
	 * together, and the placeholder points at the field instead of inviting a
	 * message. That is the whole point rather than a nicety: a credential typed
	 * here would be VISIBLE while it is typed and would pass through the draft
	 * store on its way to being sent, which is the exposure the dock exists to
	 * remove.
	 *
	 * NOT a second copy of `awaitingAnswer`'s semantics: for an ordinary ask the
	 * composer remains the first-class answer path (typing `yes`/`no`/ordinals),
	 * and this prop is false there. For a secret ask the composer's answer path
	 * is replaced, not merely announced — which is why it refuses input rather
	 * than only changing its placeholder. The page derives it from the same
	 * pending gate (`chat-content.tsx`), and the field it points at is the only
	 * surface that posts the value (`answerWithSecret` -> `answerGateSecret`).
	 */
	secretAnswer?: boolean;
	/**
	 * A QUEUED secret ask is waiting: the box stays usable, and a password-shaped
	 * send is confirmed first.
	 *
	 * THIS REPLACES THE LOCK, IT DOES NOT WIDEN IT (the operator's ask, `a-9e0c`;
	 * the decision `ask-queue.ts`'s `askComposerHoldsSecret` records). While a
	 * blocking secret gate waits, the composer still refuses input
	 * (`secretAnswer`), because a send in that state becomes a steer the parked
	 * turn cannot read. A queued ask is different: it is answered in the asks
	 * panel, the conversation is free, and refusing the box made the panel the
	 * only thing the user could do -- including waiting on their own answer.
	 *
	 * WHAT THE PROP CARRIES. `key` names the FIELD a fill would land in (the ask
	 * and its question, `ask-queue.ts`'s `askSecretField`); the confirm records it
	 * at the press that armed it and hands it back, so a value typed for one ask
	 * can never be posted to a different one that became the head meanwhile (agent
	 * review round 1, m1; QA round 1, Q2). `fillable` is false for an ask with
	 * more than one secret question: one value names no field there, so the
	 * confirm's primary control opens the panel instead of putting anything
	 * (design round 1, D2). `onOpen` opens the asks panel and RESOLVES WHETHER THE
	 * SURFACE TOOK THE KEYBOARD: a press (no options) always does, a refused fill
	 * (`focus: false`) does only where the composer cannot keep the caret - under
	 * the overlay sheet, where the box is `inert` - and a landed fill
	 * (`focus: false, openInSheet: false`) never does and does not open the sheet
	 * at all. The caller decides the caret with that answer rather than assuming
	 * the box is focusable. `onFill` posts one value as that
	 * field's answer and resolves WHAT HAPPENED, not merely whether it landed: a
	 * refusal, a lock, an expired ask and a missing session are four different
	 * sentences, and `false` collapsed them into "nothing happened" (agent review
	 * round 1, M1; UX round 1, U1). The draft is cleared only on `sent`.
	 *
	 * `null` and `undefined` are the ordinary composer: no notice, no guard.
	 */
	secretAsk?: {
		key: string;
		fillable: boolean;
		onOpen: (options?: {
			focus?: boolean;
			openInSheet?: boolean;
		}) => boolean;
		onFill: (value: string, key: string) => Promise<SecretFillOutcome>;
	} | null;
	/**
	 * The canonical session the aside panel addresses, or undefined on a pane that
	 * has none (a draft, a legacy pane).
	 *
	 * The panel is the ONE above-composer surface that is not derived from
	 * anything this component already holds: it is keyed by the session the
	 * dispatcher's `/btw` addressed, and the store that holds it is keyed the same
	 * way. Absent means no panel can be attached here, which is the honest answer
	 * for every harness that mounts a composer alone.
	 */
	asideSessionId?: string;
	/**
	 * Whether that session is mid-turn — the second term of the adopt gate
	 * (`asideAdoptReady`, mirroring the TUI's `_aside_can_fork`: splicing a message
	 * into a live turn is a request no provider accepts).
	 *
	 * Passed in rather than read here for the reason `canonicalStop.active` is: the
	 * page that owns the canonical stream owns the answer, and a second reading of
	 * it here is a second thing that can disagree with the Stop control beside it.
	 */
	asideStreaming?: boolean;
	/**
	 * Whether the owner queues an adopt pressed mid-turn
	 * (`features.aside_adopt_queue`). With it, `asideStreaming` no longer gates the
	 * adopt control or its chord - the owner holds the pair until the turn's next
	 * safe point - and the R6-5 withdrawal below does not apply. Without it, both
	 * behave exactly as before. Passed in for the reason `asideStreaming` is.
	 */
	asideAdoptQueue?: boolean;
	conversationId?: string;
	messages: Message[];
	currentJobId?: string | null;
	onCancelJob?: (jobId: string) => void;
	/** Ref-backed scroll-to-bottom store; isolates tail-boundary flips from re-rendering the composer. */
	scrollToBottomStore?: ScrollToBottomStore;
	isFarFromBottom?: boolean;
	/** Keep Jump in the shelf when a host control occupies the floating strip. */
	dockScrollToBottom?: boolean;
	/**
	 * The user entered, pasted, or attached non-empty composer input.
	 *
	 * Called whenever non-empty text or an attachment enters the composer so
	 * draft warming automatically re-arms after a model/cwd/peer change,
	 * a recipient change, `retireDraftWarm` (404), or
	 * a transient mint failure; the consumer's latches (`useWarmSession` by
	 * `sessionId` and `ensureDraftWarm` by `warmId` / in-flight mint) make
	 * repeat calls an O(1) no-op while already warm or warming.
	 */
	onComposerInput?: () => void;
	/** New messages landed while the reader was scrolled up. */
	hasNewActivity?: boolean;
	scrollToBottom?: () => void;
	/** In-flow content from a host that owns the leading side of the dock shelf. */
	shelfStart?: React.ReactNode;
	/**
	 * Canonical-session stop control. Unlike the legacy job cancel, a turn in
	 * flight does NOT disable the composer: typing during a turn sends it with the
	 * configured default mode, and
	 * a pending gate is answered here. So the stop button sits beside Send
	 * rather than replacing it, and only while the owner is actually working.
	 *
	 * `active` is the TURN-ALIVE pair (`frontend ?? heldFrontend`'s streaming,
	 * round 1's D2) AND the backend's `session_interrupt` capability, folded at
	 * the call site rather than here so that the ESCAPE accelerator's own
	 * predicate can be the same expression (`use-interrupt-on-escape.ts`). An
	 * older backend therefore renders no control at all rather than one whose
	 * every press is refused: the button promises this session's CURRENT WORK,
	 * and the only other route this build has for stopping work is `/stop`, which
	 * ends the session - a different promise than the control makes.
	 *
	 * `stopping` is the press's own window (`stopOutcome` in `pending` or
	 * `awaiting-end`), riding along for the one surface that answers where the
	 * finger is: the empty box's placeholder (design round 1, D6) says the press
	 * landed instead of re-teaching `Esc stops` while it is already in flight.
	 */
	canonicalStop?: { active: boolean; stopping?: boolean; onStop: () => void };
	/**
	 * A host's own words for the slot-B controls, when the chat's do not hold.
	 *
	 * The chat's Stop says "Stop this session's current work (Esc)" and carries
	 * `aria-keyshortcuts="Escape"`; its typed-while-busy Send hint ends "Esc
	 * stops the turn". Both are true of the chat and false of the child
	 * composer (`run-child-composer.tsx`), where Stop PAUSES a subagent
	 * (resumable) and Esc never stops anything (design round 1, D1 — the
	 * tooltips promised a key that did not do that). Absent on every chat
	 * mount, which is what keeps chat unchanged.
	 *
	 * `stopKeyshortcuts`: the Stop button's `aria-keyshortcuts`; `null` removes
	 * the attribute for a host whose Stop has no key.
	 */
	controlHints?: {
		stop?: string;
		steer?: string;
		stopKeyshortcuts?: string | null;
	};
	/**
	 * The last interrupt's own answer, or null for the common silent case.
	 *
	 * Deliberately NOT the `sendError` alert, which is the failure register: this
	 * sentence states the outcome of the user's own press - a stop that worked
	 * (naming work that outlived it), or an answer of "nothing was running"
	 * (operator incident, 2026-10-07) - so routed through the alert it would read
	 * as an error and take `role="alert"`'s assertive announcement for a press
	 * the user just made themselves. Muted ink and its own line, which is what
	 * `heldNotice` and `refusedNotice` do in that same region for the same reason.
	 */
	interruptNotice?: string | null;
	/**
	 * The last send that failed, rendered against this composer rather than at
	 * the top of the page.
	 *
	 * A failed send leaves the user's text in this textarea (see
	 * `useMessageInput.handleSubmit`, which retires a draft on admission and not
	 * on the keypress), so the failure and the message it names are the same
	 * object and belong in the same place. The previous banner rendered at the
	 * very top of the chat column, measured 709px away from the composer holding
	 * the text it was talking about, and re-printed that text into a read-only
	 * box - a second copy of an input the user could already edit.
	 *
	 * `actions` is the "what to do" half of the error contract (branding § 8):
	 * an errorCode that has a specific remedy supplies it here, so the remedy
	 * travels with the message instead of being stranded wherever the message
	 * used to render.
	 */
	sendError?: ComposerSendError;
	/**
	 * The pane's stop question, mounted in the band directly above the box.
	 *
	 * STOP IS THE CONTROL THIS QUESTION IS ABOUT, and the composer is the only
	 * entry point that raises it (the card has its own inline copy). Rendering
	 * it anywhere else in the pane put the answer at the far end of the
	 * conversation from the press (design D6, UX U7), so the band - the same
	 * place a failed send renders - is the placement: the question appears where
	 * the user is already looking, the transcript above yields instead of
	 * shifting, and the two choices sit one step from the Stop they replace.
	 *
	 * A node from the host that owns the admission gate (`useSoundStopGate`),
	 * not a boolean: this composer has no business knowing what a sound call is.
	 * Kept outside the dock because confirmation belongs to the host gate,
	 * not to the draft or its editor controls.
	 */
	stopConfirmation?: React.ReactNode;
	/**
	 * The label pool an empty chat samples from. `readonly` because the pool is
	 * a constant the caller owns: the composer draws a sample and never sorts,
	 * appends to or otherwise edits what it was handed.
	 */
	initialSuggestions?: readonly WithoutParams[];
	/**
	 * True when the app KNOWS no model provider is connected (the census was
	 * read and nothing answers; see `useProviderStatus`). The empty chat then
	 * shows the connect card instead of suggestion chips, the placeholder says
	 * what to do, and a status line offers "Connect" -- design audit section 6.
	 * Typing stays allowed so a draft is never lost; the backend's own notice
	 * still answers a send. A plain prop rather than a hook read here, so the
	 * composer stays mountable without a query client in its Node tests.
	 */
	noProvider?: boolean;
	/**
	 * A provider IS connected and no model can be named for it yet (UX round 5, U21).
	 *
	 * WHY THE COMPOSER NEEDS IT SEPARATELY: `noProvider` covers "nothing is connected",
	 * and this is the state one step past it -- a first run whose provider is connected
	 * but whose default was deliberately NOT written, because the backend lists no
	 * models for it. Measured live: the band said "Choose a model", `Send` was disabled
	 * while the box was empty, and **Enter sent anyway** -- the turn then sat at
	 * "waiting for the agent" with no completion request reaching the daemon at all.
	 * Typing is still allowed; the send is not, and the line under the box says why.
	 */
	noModel?: boolean;
	/**
	 * The app's background service is not answering (`useConnectivityStatus`).
	 *
	 * NOT a send gate: a press still goes out and the store's own failure
	 * classes still answer it, because the health read can lag a recovery by one
	 * poll. It is the composer's half of D4 (onboarding friction, 2026-11): the
	 * box says, before the press, that nothing will answer right now, and offers
	 * the reconnect the pane's status strip offers.
	 */
	serverOffline?: boolean;
	agentData?: AgentDetails | null;
	/**
	 * Working directory for this conversation, and the way to change it.
	 *
	 * `cwdWritePath` describes the write path, and it is one value rather than a
	 * callback plus a flag because its two kinds answer differently and the chip
	 * must not be able to mix them: a DRAFT stages the directory
	 * `sessions.create` will use, and a LIVE session with `session_move` moved
	 * (see `useSessionMove`). Absent means the chip renders read-only, with
	 * `cwdReadOnlyReason` saying why - the honest state for an older backend or a
	 * session still being created, rather than a control whose every use fails.
	 */
	cwd?: string;
	cwdWritePath?: DirectoryWritePath;
	/**
	 * Why the chip is read-only here. Supplied per cause rather than assumed:
	 * `moveUnavailableReason` is false on a session that is merely still being
	 * created, and the composer is the layer that knows which of the two it is
	 * looking at (agent review m1).
	 */
	cwdReadOnlyReason?: string;
	/**
	 * A directory move for this session has not been confirmed yet.
	 *
	 * Reaches the chip as `DirectoryIndicatorProps.pending`. It does change the
	 * chip's pixels - the folder glyph becomes the app's spinner, the tooltip and
	 * the live region carry the two pending sentences - because the state has to be
	 * visible on the surface the user is looking at rather than behind a hover
	 * (design review D2); the remaining anatomy is unchanged, so this is the app's
	 * existing in-flight treatment and not a new one.
	 */
	cwdPending?: boolean;
	/**
	 * Whether the backend has accepted the move in flight.
	 *
	 * The chip's two pending sentences make different claims: the first is true from
	 * the commit, the second is a statement about what the backend did. Timed, the
	 * second could announce a restart on a slow refusal; driven by the receipt, it
	 * cannot (UX review round 2, U3).
	 */
	cwdPendingAccepted?: boolean;
	isSmallView?: boolean;
	/**
	 * Centered new-chat team/agent (and optional multi-device) selector rendered
	 * inside `[data-lo-composer-splash]` directly below the welcome heading and
	 * above `<MeasuredSuggestionStack>` on empty drafts.
	 */
	draftTargetSlot?: ReactNode;

	/**
	 * THE HOST PROVIDES ITS OWN HORIZONTAL GUTTER (mini restyle, design D1/D2).
	 *
	 * `CHAT_COLUMN_INSET` exists to put the composer's outer edge on the SAME line
	 * as the transcript above it - 16px of transcript padding plus the 8px
	 * scrollbar gutter it reserves - and its own comment forbids compacting it,
	 * because compacting one side of a shared edge is a misalignment. A host with
	 * no transcript has no such edge to match: the mini frame's own padding IS the
	 * edge, and inheriting the chat's inset put the box 24px in from the header
	 * and the hint that sit at the frame's edge (measured: 12 / 12 / 36 in a 640
	 * window). Declared here rather than papered over with a negative margin. It is
	 * an OPT-IN, defaulted false, so every existing host keeps the shared edge it
	 * has today and only a host that is its own gutter says so (reviewer R2-1).
	 */
	ownGutter?: boolean;
	/**
	 * History has not resolved yet, so "no messages" is not yet a FACT.
	 * The empty state is a claim about the conversation; making it before the
	 * transcript loads is how a populated chat flashed "no messages yet" and
	 * then repainted (design D7).
	 */
	isHydrating?: boolean;
	/**
	 * This host supplies no legacy transcript, so the empty-chat prompt is never
	 * drawn. A host with its own trajectory can still supply `scrollToBottom`.
	 *
	 * THE MINI VIEW'S OWN FACT, and the reason it is not `isHydrating`: that prop
	 * says "a page is still owed" (a moment), while a transcriptless host owes no
	 * page in any state - the composer is a send box and the host paints
	 * everything around it. `messages: []` alone would render the greeting, the
	 * brand mark and the suggestion chips (the empty chat's splash), which a
	 * hotkey-summoned quick-send view must not claim. This suppresses the splash
	 * and bottom-anchors the box; the transcript-bearing hosts keep their
	 * splash by leaving it off.
	 */
	transcriptless?: boolean;
	/**
	 * Which speech-to-text registration this composer owns, defaulted to the
	 * chat's own id so every existing host keeps registering where it does today.
	 *
	 * WHY IT IS A PROP AT ALL. The push-to-talk binding is dispatched through a
	 * module-level `Map` of handlers keyed by this string
	 * (`use-speech-to-text-manager.ts`), and `Map.set` keeps ONE handler per key.
	 * Two composers live at once - the chat pane and a host that mounts its own
	 * box beside it - would therefore have the second mount silently REPLACE the
	 * first, so the chord dispatched to the wrong box (or to an unmounted one)
	 * and the displaced composer's hold stopped answering. A host that mounts a
	 * second live composer supplies its own id; the default keeps the single-host
	 * case byte-identical.
	 */
	speechRegistrationId?: string;
	/** A second live session receives addressed focus without becoming the
	 * destination of the primary window's unscoped focus requests. */
	focusScope?: string;
	/**
	 * Whether this box may take the caret ON ITS OWN INITIATIVE - the mount, and
	 * the moments a refused box becomes writable again (a session is picked in the
	 * strip's "Send to", a busy turn ends, a secret answer is posted). Left unset
	 * by the hosts whose composer is the page's primary action: the chat pane, the
	 * mini view's quick-send popup, and the Agents tab's hero.
	 *
	 * FALSE IS FOR A HOST WHOSE COMPOSER IS A SECONDARY INTERACTION on a page that
	 * scrolls. The projects detail's quick-send strip sits at the foot of a long
	 * scroller, and the self-focus therefore moved the PAGE: taking focus scrolls
	 * the element into view (HTML's focusing steps, centred), so the project
	 * scrolled the reader down to a box they had not asked for the moment it
	 * opened (operator, 2026-10-08: "for projects the composer is an optional
	 * interaction, not the primary one, so ... it shouldn't [focus], and we should
	 * stay scrolled at the top when clicking in").
	 *
	 * WHAT IT DELIBERATELY DOES NOT CHANGE: the dictation hand-back. A take moves
	 * the caret to the mic control (a click, or the push-to-talk chord), and this
	 * effect is what returns it to the box when the take ends - with the caret
	 * left on the mic, Enter re-triggers a recording instead of sending. An
	 * opted-out host keeps that hand-back and loses only the claim; the effect
	 * below is written so the two cannot be collapsed into one `if (autoFocus)`.
	 *
	 * A boolean rather than a mode, because the guards below already skip the
	 * claim when another text field holds focus, when nothing is connected, or
	 * while a take is running - so an "always" value would be false about cases
	 * that never reach the focus call. Default true, because that is the
	 * primary-action case a shared component's default has to be; a host whose
	 * composer is secondary says so by name.
	 */
	autoFocus?: boolean;
	/**
	 * Whether the `@` affordance may be offered at all — see
	 * `UseAtPickerArgs.enabled` for the two states this folds and why it fails
	 * closed.
	 *
	 * ONE PROP FOR BOTH SURFACES it gates, because they are one mechanism: the list
	 * that writes the token and the fill that asserts it. `undefined` is the same as
	 * false, which is what a caller that has not thought about it gets — the composer
	 * offering a chip the harness will not expand is the defect this exists for, so
	 * a broken wire has to fail in the quiet direction.
	 */
	mentionsEnabled?: boolean;
	/**
	 * Whether the HARNESS is why the affordance above is absent, which the composer
	 * has to be told separately.
	 *
	 * The flag above is false for two different facts — a turn in flight, and a
	 * harness that does not carry references — and only the page owns the answer to
	 * the second, because the capability read is its. The composer's sentence for it
	 * ("this backend cannot carry file references…", UX round 2's U12) must not be
	 * said over a turn: that would be a claim about the backend made from a fact
	 * about the turn.
	 */
	mentionsUnsupported?: boolean;
	/**
	 * The conversation is not on this machine (M6), so nothing typed here could
	 * be sent anywhere.
	 *
	 * A separate gate from `isHydrating`, which is about not knowing yet: this
	 * one is a known answer, and it is the one state where leaving the composer
	 * writable invites a doomed action. The transcript above it names the state
	 * and offers the way out; this only refuses the keystroke.
	 */
	unavailable?: boolean;
	/**
	 * Why it is `unavailable`, when the device it is on no longer shares it with
	 * this one. Changes the box's words only; `unavailable` still does the refusing.
	 */
	accessEnded?: boolean;
	/**
	 * Whether this pane can address a SESSION — the dispatcher's own question.
	 *
	 * The page builds one dispatcher per pane and hands it the canonical session id
	 * it may address (`chat-page.tsx`), so this is that answer, stated once beside
	 * the dispatcher instead of re-derived here. The composer needs it because two
	 * of its sentences are about what the NEXT Enter can do — the popup's arming
	 * line and the staged note — and a pane that cannot address a session answers
	 * both with the dispatcher's refusal clause rather than a promise.
	 *
	 * Optional, and absent means NO session to address: the only callers that leave
	 * it out are the story fixtures, and the honest reading of "nobody said" is the
	 * one that does not promise a run. It is deliberately NOT derived from
	 * `sessionStatus` (present on a draft pane, from the preview) or from
	 * `conversationId` (on a draft pane that is the PANE's identity, a non-empty
	 * string) — that derivation is exactly how the note came to promise a goal on
	 * the pane whose next Enter is refused (UX U1).
	 */
	paneHasSession?: boolean;
	/** Reserve the main conversation's metadata slots even before its readings arrive. */
	reserveConversationChrome?: boolean;
	/** Inert strip only, between local creation and the session's first snapshot. */
	openingPreview?: CanonicalFrontendState | null;
	/** Only the initiating pane's first, still-unanswered prompt may bridge a receipt. */
	openingRequestId?: string | null;
	/** The transcript and strip announce a sustained opening gap together. */
	deferReconnectNotice?: boolean;
	/**
	 * The session's own readings — model, effort, context, spend — and the way
	 * to open each one's picker.
	 *
	 * Optional because the legacy (non-canonical) chat path has no canonical
	 * snapshot to read and no command dispatcher to hand back; there the strip
	 * simply does not mount. `onCommand` runs a slash command exactly as typing
	 * it would, which is what keeps the chips from becoming a second way to
	 * reach a picker. See `session-status/session-status-strip.tsx`.
	 */
	sessionStatus?: {
		frontend: CanonicalFrontendState | null;
		/**
		 * The ask lane's frame, resolved by the page from the canonical snapshot and
		 * the aggregate index (`session-asks.ts`).
		 *
		 * PASSED SEPARATELY FROM `frontend` on purpose: the status row's other
		 * readings (goal, loop, model) still come from the raw canonical snapshot,
		 * and only the ask item needs the merged frame. A caller that does not
		 * supply it (a story, a host with no ask lane) leaves the row on
		 * `frontend`, which is the pre-fix reading.
		 */
		asks?: SessionAskFrame | null;
		/** Trusted catalogue source, not credential-owner metadata or mesh membership. */
		servingLocality?: "local" | "remote";
		onCommand?: (
			invocation: SlashCommandInvocation,
			anchor?: HTMLElement,
		) => void;
		/** The rungs `/effort` accepts; see `SessionStatusStripProps`. */
		effortEntities?: readonly unknown[];
		/** A chosen model the owner has not confirmed; see `SessionStatusStripProps`. */
		pendingModel?: CanonicalModel | null;
		/**
		 * Durable settings-intent slots and their actions
		 * (`features.settings_intents`): rendered as a chip line above the control
		 * row, and the pending effort level painted on the band. Absent without
		 * the capability, which leaves the composer exactly as before.
		 */
		settingsIntents?: SettingsIntentsBand;
		/**
		 * This pane is a NEW conversation's draft: there is no session yet, so the
		 * readings come from `sessions.preview` and render inert unless the backend
		 * can select for a draft. See `SessionStatusStripProps["draft"]` for why the
		 * state is passed in rather than inferred from a missing dispatcher.
		 */
		draft?: boolean;
		/**
		 * Open a model or effort picker for this DRAFT pane's own selection.
		 *
		 * Absent unless the backend advertises the capability, which is what leaves
		 * the two readings inert with their existing copy on a backend that cannot
		 * honour a pick. See `SessionStatusStripProps["onOpenDraftPicker"]`.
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
		/** Whether this DRAFT pane's model is resolved; see the strip's own note. */
		draftResolved?: boolean;
		/**
		 * The readings are the last ones the session reported, held across a
		 * transient stream gap; see `SessionStatusStripProps["held"]`.
		 *
		 * Forwarded verbatim rather than derived here: a composer that recomputed
		 * this from its own `isLoading` or from the absence of a `frontend` would be
		 * a second authority for a fact the session handle owns.
		 */
		held?: boolean;
		/**
		 * The readings are Frame-1 cached metadata from the in-memory paint cache
		 * while the authoritative snapshot is still in flight (round 4, D2b).
		 * Kept separate from `held` (reconnect hold) so cached revisits render
		 * a subtle contrast-safe visual cue without triggering reconnect copy.
		 */
		cached?: boolean;
		/**
		 * The CONTEXT reading specifically was carried from before a cold/attaching
		 * snapshot, while the rest of the cluster is live; see
		 * `SessionStatusStripProps["contextHeld"]`. Forwarded verbatim for `held`'s
		 * reason: the pane owns which frame produced the number.
		 */
		contextHeld?: boolean;
		/**
		 * The readings were dropped at a spent retry budget (task-17, U4); see
		 * `SessionStatusStripProps["readingsDropped"]`. Forwarded verbatim, for
		 * the reason `held` is: the pane owns the distinction between "never
		 * arrived" and "dropped", and this composer must not re-derive it.
		 */
		readingsDropped?: boolean;
		/**
		 * Whether the backend advertises `features.cost_channels`; see
		 * `SessionStatusStripProps["costChannels"]`. Forwarded verbatim, for the
		 * reason `held` is: the capability is the pane's read (`useDesktopCapabilities`)
		 * and the strip calls no query hooks of its own.
		 */
		costChannels?: boolean;
		cloudCompute?: SessionStatusStripProps["cloudCompute"];
		cloudStarting?: boolean;
		/**
		 * A chosen effort the owner has not confirmed, for a host with no
		 * settings-intents band (the child composer's stash for its next resume,
		 * M3). When `settingsIntents` is present its own slot wins, as before.
		 */
		pendingEffort?: string | null;
		/**
		 * This host has no credible context reading to show; see
		 * `SessionStatusStripProps["withholdContext"]`.
		 */
		withholdContext?: boolean;
		contextReadOnly?: SessionStatusStripProps["contextReadOnly"];
		jobDuration?: SessionStatusStripProps["jobDuration"];
	};
	/**
	 * Run the command the composer's planner pulled out of the draft, and report
	 * what happened to it.
	 *
	 * The SAME dispatcher the chips use, so a command cannot take a second route
	 * with its own outcome mapping. The composer owns the restore/splice decision
	 * afterwards because it is the only place that knows what it held before; when
	 * absent (the legacy chat path has no command dispatcher), nothing is ever
	 * spliced and the draft sends as prose.
	 *
	 * It is handed the planner's answer — a `SlashCommandInvocation` — rather than
	 * the draft: the decision about WHAT a draft submits is the planner's alone
	 * (see `slash-submit.ts`), and this signature is what makes a second such
	 * decision impossible.
	 */
	onSlashCommand?: (
		invocation: SlashCommandInvocation,
	) => Promise<SlashDispatchOutcome>;
	/**
	 * Say something in the composer's own note idiom.
	 *
	 * The dispatcher already owns that surface (`useSlashDispatch`'s `note`), so
	 * the composer borrows it rather than growing a second one. Used for the three
	 * outcomes a user cannot read off the box: a mid-draft name-list command whose
	 * list cannot answer, a staged reassembly that did NOT send, and a staged
	 * ARMING by a pick (the goal is set by the next Enter, not by this one).
	 */
	onSlashNote?: (text: string) => void;
	/**
	 * The credential-store seam: called after credentials cited in a send have
	 * been stored, with the session they were stored against.
	 *
	 * The composer used to repair the picker's own cache here, through
	 * `useQueryClient()` — which made a QueryClient provider a MOUNT requirement
	 * for every host, and the mini view's document mounts none. The repair is the
	 * HOST's now: the chat page invalidates `desktopKeys.credentials(sessionId)`
	 * (the same key the picker reads), and a host with no cache simply omits
	 * this. Nothing is called when nothing stored: a refusal already has its own
	 * notice, and an empty store must not make a picker re-ask for an empty
	 * list.
	 */
	onCredentialsStored?: (sessionId: string) => void | Promise<void>;
	/** Only canonical chat has a cascade and local draft ownership. */
	chatDictation?: ChatDictation;
	/**
	 * The credential probe's answer, for the voice-input gate: whether a speech
	 * surface may be enabled on this machine (`canUseRadientSpeech`, the shared
	 * session-first capability), and the class the disabled tooltip states when
	 * it may not (`speechBlock` — see `@shared/lib/speech-gate` for the ladder:
	 * `sign-in` only for an ANSWERED "no account" or a refused credential,
	 * `checking` while the read is in flight (or the feature negotiation ahead
	 * of it has not answered), `could-not-check` for an outage or a failed
	 * negotiation, `offline` for the server being down; issue #674, design
	 * round 1, D1; design round 2, D6 for the negotiation's own window).
	 *
	 * The composer cannot ask this itself any more, for the mount reason
	 * `onCredentialsStored` states: the probe is a react-query read
	 * (`useRadientCredentialProbe` -> `useCredentials`). The chat reads it in
	 * `chat-content.tsx` and passes the answer; a host with no such probe leaves
	 * the default, which reads as "no key" — the fail-closed direction, matching
	 * `mentionsEnabled` — and carries the neutral `could-not-check` block rather
	 * than the sign-in sentence, because no read stands behind it (design round
	 * 2, D7).
	 */
	recordingProbe?: {
		canUseRadientSpeech: boolean;
		speechBlock: RadientSpeechBlock;
	};
	/**
	 * Fired on every change of this composer's take state (the same fact
	 * `setDictationActive` writes to the shared manager), so a host's own guards
	 * — the mini frame's blur and Esc — can defer to a live recording.
	 *
	 * A callback rather than only the module read because a React host keeps it
	 * as state; a host that needs the answer synchronously at event time can
	 * call `isDictationActive()` from
	 * `@shared/hooks/use-speech-to-text-manager` instead, which is current by
	 * construction. Fires once with `false` when the composer mounts, and is NOT
	 * fired on unmount (the surface that owned the take is gone).
	 */
	onDictationStateChange?: (active: boolean) => void;
	/**
	 * The host's own sentence for the box's INVITATION slot, in place of the
	 * app's `idle` line ("Ask anything. @ adds files, / runs commands") — the
	 * mini view's copy.
	 *
	 * Only the invitation: every state sentence (refusals, the recording line,
	 * gates, the sending line) still outranks it through `composerPlaceholder`,
	 * because those describe facts about the box that a host's copy cannot.
	 */
	placeholderOverride?: string;
};

/**
 * How long a send-failure alert stays put before the next keystroke retires it.
 *
 * Dismiss-on-edit is right - an alert over text the user has since fixed is the
 * defect this whole change replaces - but at zero delay it fired on the first
 * character, taking two sentences and up to three remedy buttons off screen
 * before they could be read. Long enough to read the first line, short enough
 * that a user who is deliberately rewriting never notices it.
 */
const ALERT_READ_DWELL_MS = 1500;

/**
 * `promise`, or a rejection once `ms` has passed.
 *
 * The credential store sits ON THE SUBMIT SEAM (§9), so an answer that never
 * comes cannot be waited for indefinitely: a never-resolving transport would park
 * the composer behind a spinner with the user's message inside it. The TUI bounds
 * the same wait with `CREDENTIAL_STORE_TIMEOUT_S` and degrades LOUDLY rather than
 * holding the box, and this is that bound — now applied to one ATTEMPT rather
 * than to the whole seam (see the two constants below). The timer is cleared on
 * both outcomes so a late answer cannot leave a rejection nobody handles.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	/*
	 * A FUNCTION DECLARATION, not a generic arrow, and that is not a style
	 * preference: `canonical-chat.test.mjs` walks this file with a minimal JSX
	 * scanner to assert that no ancestor of the slash popup clips it, and a
	 * `<T,>` arrow reads to that walker as an opening tag — it loses the tree
	 * and the guard fails closed with "the instrument is broken". The walker is
	 * right to refuse rather than guess; the cost here is one declaration.
	 */
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error("credential store timed out")),
			ms,
		);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/**
 * How long ONE store attempt may take before this seam stops waiting for it.
 *
 * THE TRANSPORT'S OWN BUDGET FOR THIS OP, and that is the whole correction. This
 * seam used to cut the store off at the TUI's 5 s (`CREDENTIAL_STORE_TIMEOUT_S`),
 * copied on the reasoning that "the two products give up at the same moment" —
 * but the two products do not have the same transport, and the copy is what
 * produced the false citation in the operator's session. The TUI stores through
 * an IN-PROCESS call to a session that is already live, where five seconds can
 * only mean a hung socket; this store crosses to a session RUNTIME that may not
 * be running yet, and the route has to engage one before it can answer
 * (`desktop_lifecycle.py` → `bridge.remote.bind_runtime()`). Measured on this host
 * against a real isolated backend, `2026-09-19`: a cold store answered 200 in
 * 4.2 s, and six concurrent cold stores answered 200 in 5.6-8.2 s; the resolution
 * round's own independent measurement through the app's proxy the next day saw
 * 1.09-1.47 s cold and 1.33-3.51 s for six in flight, and the operator's own
 * first message landed behind an engage whose boot lines arrived ~13 s after the
 * spawn. Every one of those writes was past the old 5 s bound, and all of them
 * landed.
 *
 * So the bound is `desktopRequestTimeoutMs`, the transport's own deadline for
 * this op (main's 20 s control budget plus its 5 s renderer margin) — the same
 * rule `desktop-api.ts` states for that margin, applied to the seam: the
 * composer must never be the layer that gives up first, because the layer that
 * knows the HTTP status is the one that can tell a refusal from a silence. The
 * wait is not wasted either: the message cannot be sent before the runtime the
 * store needs is up, so this is the send's own wait, reported rather than hidden.
 *
 * THE WHOLE SEAM'S WAIT IS THIS PLUS TWO SHORTER ONES, and saying so is the
 * point of the number being a constant rather than an expression: one credential
 * that nothing ever answers costs 25 s here, then a 5 s re-issue, then a 5 s list
 * read — **35 s** at worst, and every second of it is a second the alternative
 * spends asserting something false. A credential that answers at all costs a
 * fraction of that (a refusal pays only the list read; the measured rows came in
 * between 6.9 s and 30 s end to end). Credentials resolve CONCURRENTLY, so N
 * cited in one message cost that same worst case rather than N times it.
 */
const CREDENTIAL_STORE_TIMEOUT_MS = desktopRequestTimeoutMs(
	"sessions.credential",
);

/**
 * How long a RESOLUTION step may take, once a first attempt proved nothing.
 *
 * Shorter than the attempt above on purpose. A resolution runs only after the
 * store already spent the op's full budget without an answer, and its job is to
 * catch a response that was LOST while the write landed — an engaged runtime
 * answers it in milliseconds. Waiting the whole budget again would not find more
 * truth; it would only park the send, which is the failure the seam's bound
 * exists to prevent. Both resolution steps (the re-issue and the list read) are
 * bounded by this one value, so the seam's own worst case is the attempt above
 * plus two of these — see that constant for the arithmetic.
 */
const CREDENTIAL_RESOLVE_TIMEOUT_MS = 5000;

/** What one store attempt settled, or `null` when it settled nothing at all. */
type CredentialStoreAttempt =
	| { kind: "stored" }
	| { kind: "fate"; fate: CredentialFate };

/**
 * One store attempt, and the classification of every way it can end.
 *
 * WHAT THE WIRE CAN AND CANNOT SAY, because this is where the last false
 * citation lived. `{ kind: "stored" }` is an answer that the store took the
 * value. `{ kind: "fate" }` is an answer that says the value is NOT there — and
 * it is a CANDIDATE, not a verdict, which is the correction the first round of
 * review forced: the route collapses the store's own refusal AND the owner's own
 * `disconnected` answer into ONE 409 with no reason in the body
 * (`server/routes/desktop_lifecycle.py` raises it whenever
 * `bridge.remote.credential_op` returns `not result.get("ok")`, and
 * `session/attached.py`'s `credential_op` returns exactly that shape both when
 * the viewer is not connected and when the client RAISED — i.e. for a lost reply
 * over a landed write, `run_credential_verb` having applied the store before it
 * returned). So a 4xx proves that something ANSWERED; it does not prove the value
 * is absent, and the caller therefore confirms every non-store answer against the
 * session's own list before citing it (`sessionHoldsCredential`).
 *
 * `null` is the third answer and the one this change exists for: a transport
 * failure or this composer's bound expiring (`status: null`), and any 5xx
 * including the transport's own `504` — none of which says anything about the
 * write. It used to be reported as `"unreachable"`, i.e. as `[credential NOT
 * stored — the session could not be reached]`, on the strength of a silence, and
 * the operator's own session is the measured proof that a store can be silent
 * here and still land.
 */
async function attemptCredentialStore(
	sessionId: string,
	payload: CredentialPayload,
	timeoutMs: number,
): Promise<CredentialStoreAttempt | null> {
	try {
		const answer = await withTimeout(
			desktopResult<{ data?: { ok?: boolean; reason?: string } }>({
				op: "sessions.credential",
				sessionId,
				action: "store",
				key: payload.key,
				value: payload.value,
			}),
			timeoutMs,
		);
		if (answer?.data?.ok === false)
			return {
				kind: "fate",
				fate: answer.data.reason === "empty-key" ? "rejected-key" : "lost",
			};
		return { kind: "stored" };
	} catch (error) {
		const status = error instanceof DesktopControlError ? error.status : null;
		if (status !== null && status >= 400 && status < 500)
			return { kind: "fate", fate: "lost" };
		return null;
	}
}

/**
 * Whether the session's own store holds `key`: present, absent, or unreadable.
 *
 * Three answers rather than a boolean, because the two callers need different
 * halves of the same read and collapsing them is how the last false citation got
 * in:
 *
 *  - `true` — a POSITIVE WITNESS. The list names the key, so the write landed and
 *    the citation can be the confident one the model needs, whatever the store op
 *    itself said (or failed to say);
 *  - `false` — the read ANSWERED with a name list and the key is not in it. Enough
 *    to confirm a refusal **when nothing was left in flight** (see
 *    `resolveCredentialStore`, which is where that condition lives); never enough on
 *    its own, because the store request that preceded it may still be in flight
 *    behind the same cold engage, or may have landed under a runtime that has since
 *    retired;
 *  - `null` — the read itself could not answer, OR answered with nothing this
 *    function can read as a name list. Proves nothing in either direction, so the
 *    caller may not cite either outcome.
 *
 * WHAT COUNTS AS UNREADABLE, and why it is checked here rather than left to the
 * parser (code review round 2, R2-m2). `credentialNamesFrom` is deliberately total
 * — it returns `[]` for a body it cannot parse — so reading THIS answer through it
 * alone collapsed "a list that does not name the key" and "a list I could not read"
 * into the same `false`, which is the same class of mistake as a 4xx being read as a
 * verdict, one layer down. A 2xx carrying no `credentials` array, or carrying
 * `ok: false` (the owner's own `disconnected` answer to a list it never performed),
 * is therefore `null`.
 *
 * The one reader of the store's name list this seam is allowed to use is
 * `credentialNamesFrom` (§9.7).
 */
async function sessionHoldsCredential(
	sessionId: string,
	key: string,
	timeoutMs: number,
): Promise<boolean | null> {
	try {
		const answer = await withTimeout(
			desktopResult<unknown>({
				op: "sessions.credential",
				sessionId,
				action: "list",
			}),
			timeoutMs,
		);
		const data = (
			answer as {
				data?: { ok?: boolean; credentials?: unknown };
			} | null
		)?.data;
		if (data?.ok === false || !Array.isArray(data?.credentials)) return null;
		return credentialNamesFrom(answer).includes(key);
	} catch {
		return null;
	}
}

/**
 * Everything this seam can find out about one credential, cheapest proof first.
 *
 * THE DECISION TABLE, and each row is a thing the wire can and cannot say:
 *
 * | first attempt | re-issue | list read | citation |
 * | --- | --- | --- | --- |
 * | `ok` | — | — | stored |
 * | a refusal | not re-issued — an answer is an answer | names the key | stored — the 409 was a lost reply |
 * | a refusal | not re-issued | answered, no key | the refusal stands: two agreements, and nothing left in flight |
 * | a refusal | not re-issued | unreadable | unconfirmed |
 * | silent | `ok` | — | stored |
 * | silent | a refusal | names the key | stored |
 * | silent | a refusal | answered, no key | unconfirmed — and this row is review round 2's R2-m1 |
 * | silent | silent | anything | unconfirmed |
 *
 * THE SILENT ROW ABOVE IS THE ONE THAT MOVED IN ROUND 2, and the mechanism is why:
 * `withTimeout` clears its own timer but does NOT cancel the request it wrapped, so a
 * silent first attempt's write can still be in flight — or land — after the list has
 * answered. An absent name at that moment is therefore not a name that will never
 * arrive, and the re-issue's 4xx is that same 409 the route also raises for the
 * owner's own `disconnected` reply to a write it applied. The refusal citation needs
 * an ANSWER and nothing outstanding; with a silence in the history it has neither,
 * so the seam says only what it knows. The round-1 code returned the refusal here
 * while this table said `unconfirmed`; the table was right and the CODE was wrong —
 * the opposite of what a documentation-only fix would have assumed.
 *
 * The re-issue runs only when the first attempt was SILENT, because that is the
 * only state a second attempt can repair: a refusal is an answer, and repeating it
 * changes nothing on the wire. The list read runs after either, because a positive
 * witness settles both states, and it is the only step that can tell a refusal
 * from a lost reply about a write that landed.
 */
async function resolveCredentialStore(
	sessionId: string,
	payload: CredentialPayload,
): Promise<CredentialStoreAttempt | null> {
	const first = await attemptCredentialStore(
		sessionId,
		payload,
		CREDENTIAL_STORE_TIMEOUT_MS,
	);
	if (first?.kind === "stored") return first;
	/*
	 * Whether the FIRST attempt was silent decides what a refusal is worth below,
	 * and the reason is in the table above: a silence leaves a write that nothing
	 * here cancelled, so a no-name answer taken afterwards cannot settle it.
	 */
	const silentFirst = first === null;
	let attempt: CredentialStoreAttempt | null = first;
	if (attempt === null)
		attempt = await attemptCredentialStore(
			sessionId,
			payload,
			CREDENTIAL_RESOLVE_TIMEOUT_MS,
		);
	if (attempt?.kind === "stored") return attempt;
	const holds = await sessionHoldsCredential(
		sessionId,
		payload.key,
		CREDENTIAL_RESOLVE_TIMEOUT_MS,
	);
	if (holds === true) return { kind: "stored" };
	if (holds === false && attempt !== null && !silentFirst) return attempt;
	/*
	 * Either nothing answered at all, the store answered after a silence (which is
	 * not proof of anything while that silence's write may still land), or the list
	 * could not answer — and in every one of them the seam knows of no key it may
	 * cite as missing. `null` is that state, and the caller renders it as the one
	 * citation that claims nothing.
	 */
	return null;
}

const EMPTY_REPLIES: Reply[] = [];
const EMPTY_ATTACHMENTS: Attachment[] = [];

/**
 * The send control's tooltip while the agent works: the mode's own sentence,
 * so a queue/both default never shows the old steer wording. `steer` names
 * its own key (`steer_hint_steer`, text-identical to the absent-mode key);
 * only an ABSENT mode falls back to `steer_hint`, so neither key is dead.
 */
export const steerHintKey = (
	mode: ComposerDeliveryMode | undefined,
):
	| "ui.chat.composer.steer_hint"
	| "ui.chat.composer.steer_hint_steer"
	| "ui.chat.composer.steer_hint_queue"
	| "ui.chat.composer.steer_hint_both" => {
	if (mode === "queue") return "ui.chat.composer.steer_hint_queue";
	if (mode === "both") return "ui.chat.composer.steer_hint_both";
	if (mode === "steer") return "ui.chat.composer.steer_hint_steer";
	return "ui.chat.composer.steer_hint";
};

/**
 * Paste and pathless drop hold their origin until this read and the chip write
 * finish. Abort, error and failure to start must also settle the read: none
 * produced a chip, so none should leave a blank draft marked as busy.
 */
const readFileAsDataUrl = (file: File): Promise<string | null> =>
	new Promise((resolve) => {
		try {
			const reader = new FileReader();
			reader.onload = (event) =>
				resolve(
					typeof event.target?.result === "string" ? event.target.result : null,
				);
			reader.onabort = reader.onerror = () => resolve(null);
			reader.readAsDataURL(file);
		} catch {
			resolve(null);
		}
	});

/**
 * The pending gate's first option that a user could actually reach, or null.
 *
 * A held card (an answer in flight, or one already answered) renders every option
 * `disabled`, so this matches nothing and the caller leaves the key event alone.
 */
const firstLiveAnswerOption = (): HTMLElement | null =>
	document.querySelector<HTMLElement>(
		`${ASK_OPTIONS_SELECTOR} button:not([disabled])`,
	);

/**
 * The composer's textarea, as the reader below finds it.
 *
 * Queried rather than read from a ref because the one caller
 * (`composerHoldsFocusUntouched`) runs from `chat-page.tsx`'s layout effect,
 * outside this component's render, and `COMPOSER_TEXTAREA_SELECTOR` is the same
 * handle the answer options are found by - and the same one the escape ladder's
 * field rule uses, which is why the name lives in a leaf module rather than
 * here (see `composer-field.ts`).
 */
const composerBox = (): HTMLTextAreaElement | null => {
	/*
	 * THE CHAT'S BOX, NOT THE FIRST BOX. The child reader mounts this same
	 * component (`run-child-composer.tsx`, under `[data-child-composer]`), so
	 * two textareas can match the selector at once and the first in DOM order
	 * is whichever pane renders first — the callers here (`chat-page.tsx`'s
	 * ask-gate focus hand-off) mean the CHAT's (agent review round 1, m3).
	 */
	for (const box of document.querySelectorAll<HTMLTextAreaElement>(
		COMPOSER_TEXTAREA_SELECTOR,
	)) {
		if (box.closest("[data-child-composer]") === null) return box;
	}
	return null;
};

/**
 * A staged quote's own remove control, as the removal's focus hand-off finds it.
 *
 * A `data-` marker, not the accessible name: that name is translated
 * (`ui.chat.reply.remove`), so the English spelling this used to query stopped
 * matching after a locale switch and focus fell out of the strip (i18n audit,
 * C3). The marker is emitted by `reply-preview.tsx` and named once in
 * `composer-field.ts`, where the field's own anchor lives for the same reason.
 */
/**
 * Whether the user has POINTED at the composer since it was last handed focus.
 *
 * A press on an option hands focus here (`chat-page.tsx`), which makes "the
 * composer holds focus" ambiguous between "we put it there" and "the user moved
 * on". Typing resolves that ambiguity on its own - a box with content is not
 * ours - but a CLICK into an empty box does not, and an ask gate advances on its
 * own schedule: the caret is taken, the characters typed next reach nothing, and
 * the following `Space` presses the option that stole focus and posts it as the
 * user's answer to the NEXT question (UX round 4, U13).
 *
 * Module scope rather than component state because the reader is called from
 * `chat-page.tsx`, outside this component. It is set by the textarea's own
 * `onPointerDown` - the interaction that says "I am about to type here" - and
 * cleared wherever this component hands focus over itself, so the flag means
 * "the user has taken it since we last gave it" rather than "the user has ever
 * touched it". Clearing at the hand-off rather than at the press is deliberate:
 * `focusInput` is the single place focus is given, including the press's own
 * hand-off, so a new call site cannot forget to reset it.
 */
let composerPointerTouched = false;

/**
 * Whether the composer holds focus with a box the user has neither typed in nor
 * pointed at.
 *
 * `chat-page.tsx` hands focus HERE at a keyboard press on an option, because the
 * pressed option is `disabled` the moment the press lands and a disabled control
 * cannot hold focus: the browser drops it to the document body, where it stays
 * for the whole request (UX round 3, U12). The decision itself - focus, an empty
 * box, and no pointer interaction since the hand-off - is `composerFocusIsOurs`
 * in `ask-answer.ts`, where it can be asserted without a DOM; this is only the
 * DOM read that feeds it.
 */
export const composerHoldsFocusUntouched = (): boolean =>
	composerFocusIsOurs(
		composerBox(),
		document.activeElement,
		composerPointerTouched,
	);

/**
 * Type for the imperative handle to expose focusInput method
 *
 * `preventScroll` is opt-in and off by default, because most callers are handing
 * the caret over BECAUSE the user asked for this box (the transcript's quote
 * toolkit stages a quote and wants the pen; a picker hands back after a
 * completion) - and bringing the box into view is part of honouring that. The
 * callers that set it are RESTORING a caret the user already had, where the
 * scroll would be the page moving under them: the quick-send strip's post-send
 * hand-back, where the reader may have scrolled away while the send was in
 * flight. Only this one member is read - the options object is never forwarded
 * to `focus()`, so no caller can reach the browser's other options through this
 * door.
 */
export type MessageInputHandle = {
	/** Append only a trusted, editable draft to this pane's own composer. */
	draftFailoverQuestion: (expectedConversationId: string) => void;
	focusInput: (options?: { preventScroll?: boolean }) => void;
	/**
	 * Focus the working-directory chip and open its menu.
	 *
	 * The bare `/move` form's whole effect: the destination resolves in the
	 * composer's own control rather than in a dialog, so the command has to be able
	 * to reach it. A no-op when the chip is not mounted (no directory is known) or
	 * is read-only, which is why the dispatch branch checks the capability before
	 * asking.
	 */
	openWorkingDirectoryMenu: () => void;
	/**
	 * Send whatever the box holds, exactly as the Send button does.
	 *
	 * The notice row's `Retry` is this call and nothing else, deliberately: a retry
	 * IS a send, so it takes the composer's own path - the slash/gate planner, the
	 * credential seam, the send lock - and a second implementation of "send" for
	 * the failure case is how the two come to disagree about what the user asked
	 * for (the planner is the whole of that argument in `submitMessage`).
	 */
	submitNow: () => void;
	/**
	 * Consume the composer's text as the answer a press just gave.
	 *
	 * The press path's half of the typed path's own behaviour (UX round 1, U4): a
	 * keyboard user types `1`, presses Approve, and the keystrokes used to stay in
	 * the box - focus is already there, so the next Enter sent `1` as an ordinary
	 * message (measured: a real turn started with it). Called by the winning arm
	 * of an approval press, this clears the box ONLY when what it holds IS an
	 * approval answer (`approvalAnswerValue` returns a verdict); a message someone
	 * was writing fails that test and is never touched. The ask gate keeps its
	 * inherited behaviour - its presses still leave the box alone.
	 */
	consumeApprovalAnswerDraft: () => void;
};

/* The directory and readings belong to the workspace, not to the draft.
 * Keep their shelf outside the inset editor, on the same conversation measure. */
const COMPOSER_BOX = "composer-dock mx-auto flex w-full flex-col";

// Neutral controls stay on the shell at rest; interaction spends only ink so
// the ready Send key remains the rail's one accent fill.
const COMPOSER_UTILITY_BUTTON =
	"text-ink-dim hover:bg-ink/8 hover:text-ink active:bg-ink/12 active:text-ink";

/*
 * Development render counter — the same instrument `canonical-transcript.tsx`
 * carries for its rows, and read by the composer's perf harness: incremented in
 * the render body, so a commit in which the memo boundary below bails out does
 * NOT count, which is exactly the difference the harness measures. Also exposed
 * on `window` in development builds, because an automated browser driving the
 * app cannot import this module's exports.
 */
export const messageInputRenderCount: { current: number } = { current: 0 };
if (import.meta.env.DEV && typeof window !== "undefined") {
	(
		window as unknown as {
			__messageInputRenders?: typeof messageInputRenderCount;
		}
	).__messageInputRenders = messageInputRenderCount;
}

/**
 * Keep an active `/credential` capture synchronized across a programmatic quote
 * buffer mutation (`prevBuffer -> nextBuffer`).
 *
 * - If the edit landed strictly after the active capture, `arm` and `typingAt`
 *   stay valid unchanged.
 * - If the edit landed strictly before the active capture, `arm` and `typingAt`
 *   shift by `nextBuffer.length - prevBuffer.length`.
 * - In both cases, we verify the shifted slices still match the original arm
 *   token and contiguous `MASK_CELL` run in `nextBuffer`; otherwise (or if the
 *   edit overlapped the capture), we fall back to `IDLE_CAPTURE`.
 */
function shiftCaptureForQuoteEdit(
	capture: Capture,
	prevBuffer: string,
	nextBuffer: string,
): Capture {
	if (!isArmed(capture) || prevBuffer === nextBuffer) return capture;
	let prefix = 0;
	const minLen = Math.min(prevBuffer.length, nextBuffer.length);
	while (prefix < minLen && prevBuffer[prefix] === nextBuffer[prefix]) {
		prefix += 1;
	}
	let suffix = 0;
	const maxSuffix = minLen - prefix;
	while (
		suffix < maxSuffix &&
		prevBuffer[prevBuffer.length - 1 - suffix] ===
			nextBuffer[nextBuffer.length - 1 - suffix]
	) {
		suffix += 1;
	}
	const editStart = prefix;
	const editEnd = prevBuffer.length - suffix;
	const delta = nextBuffer.length - prevBuffer.length;
	const maskLen = capture.typingAt !== null ? charsOf(capture.value).length : 0;
	const captureStart = capture.arm
		? capture.arm.start
		: (capture.typingAt ?? 0);
	const captureEnd =
		capture.typingAt !== null
			? capture.typingAt + maskLen
			: (capture.arm?.end ?? 0);

	if (editStart < captureEnd && editEnd > captureStart) {
		return IDLE_CAPTURE;
	}
	const shift = editEnd <= captureStart ? delta : 0;
	const nextArm = capture.arm
		? { start: capture.arm.start + shift, end: capture.arm.end + shift }
		: null;
	const nextTypingAt =
		capture.typingAt !== null ? capture.typingAt + shift : null;

	if (
		nextArm !== null &&
		(nextArm.start < 0 ||
			nextArm.end > nextBuffer.length ||
			nextBuffer.slice(nextArm.start, nextArm.end) !==
				prevBuffer.slice(capture.arm?.start ?? 0, capture.arm?.end ?? 0))
	) {
		return IDLE_CAPTURE;
	}
	if (
		nextTypingAt !== null &&
		(nextTypingAt < 0 ||
			nextTypingAt + maskLen > nextBuffer.length ||
			nextBuffer.slice(nextTypingAt, nextTypingAt + maskLen) !==
				MASK_CELL.repeat(maskLen))
	) {
		return IDLE_CAPTURE;
	}
	if (shift === 0) return capture;
	return {
		arm: nextArm,
		typingAt: nextTypingAt,
		value: capture.value,
	};
}

const NOOP_SCROLL_TO_BOTTOM = () => {};

/**
 * Isolated subscription boundary for `<ScrollToBottomButton>`.
 *
 * When a `ScrollToBottomStore` is supplied, crossing the 24px tail boundary or
 * receiving new off-tail activity re-renders only this wrapper instead of
 * prop-drilling through `SessionPanel` -> `ChatContent` -> `MessageInput`.
 * Direct boolean props remain supported as a fallback for stories and hosts
 * that manage the booleans directly.
 */
const SubscribedScrollToBottomButton = memo(
	function SubscribedScrollToBottomButton({
		store,
		docked,
		visible,
		onClick,
		hasNewActivity,
	}: {
		store?: ScrollToBottomStore;
		docked: boolean;
		visible: boolean;
		onClick: () => void;
		hasNewActivity: boolean;
	}) {
		const snapshot = useScrollToBottomSnapshot(store);
		return (
			<ScrollToBottomButton
				docked={docked}
				visible={store ? snapshot.isFarFromBottom : visible}
				onClick={onClick}
				hasNewActivity={store ? snapshot.hasNewActivity : hasNewActivity}
			/>
		);
	},
);

/**
 * MessageInput component
 */
const MessageInputForwarded = forwardRef<MessageInputHandle, MessageInputProps>(
	(
		{
			onSendMessage,
			inlineReplyRef,
			isLoading,
			awaitingReply = false,
			busyDefaultMode,
			awaitingAnswer = false,
			deliveryRemediesReachable = false,
			deviceHold,
			hostNotice,
			secretAnswer = false,
			secretAsk = null,
			asideSessionId,
			asideStreaming = false,
			asideAdoptQueue = false,
			conversationId,
			messages,
			currentJobId,
			onCancelJob,
			onComposerInput,
			scrollToBottomStore,
			isFarFromBottom = false,
			dockScrollToBottom = false,
			hasNewActivity = false,
			scrollToBottom: scrollToBottomOverride,
			shelfStart,
			canonicalStop,
			controlHints,
			interruptNotice,
			sendError,
			stopConfirmation,
			initialSuggestions,
			noProvider = false,
			noModel = false,
			serverOffline = false,
			agentData,
			cwd,
			cwdWritePath,
			cwdReadOnlyReason,
			cwdPending,
			cwdPendingAccepted,
			isSmallView = false,
			draftTargetSlot,
			ownGutter = false,
			isHydrating = false,
			transcriptless = false,
			speechRegistrationId = "message-input",
			focusScope,
			autoFocus = true,
			unavailable = false,
			accessEnded = false,
			mentionsEnabled = false,
			mentionsUnsupported = false,
			admissionSeamHonoured = false,
			dictatedAwayDelivery = false,
			sessionStatus,
			openingPreview,
			openingRequestId,
			deferReconnectNotice,
			onSlashCommand,
			onSlashNote,
			paneHasSession: propPaneHasSession,
			reserveConversationChrome = false,
			recordingProbe = EMPTY_RECORDING_PROBE,
			chatDictation,
			onCredentialsStored,
			onDictationStateChange,
			placeholderOverride,
			attachmentByteSizes,
		},
		ref,
	) => {
		// Copy follows backend locale changes without altering composer state or handlers.
		const locale = useI18nLocale();
		messageInputRenderCount.current += 1;
		const reserveMetadata =
			reserveConversationChrome && !sessionStatus?.withholdContext;
		const scrollToBottom = scrollToBottomOverride ?? NOOP_SCROLL_TO_BOTTOM;
		/*
		 * The canonical session's cwd is the answer where there is one; the legacy
		 * agent record is the fallback so the old backend path keeps its chip.
		 */
		/*
		 * The canonical session's cwd is the answer where there is one; the legacy
		 * store's value is the fallback below it.
		 *
		 * The AGENT RECORD is a fallback only where the chip has no live write path.
		 * A live move commits against the SESSION, so the value it displays has to come
		 * from the session's own canonical source: falling back to the agent record
		 * would put a directory the session may not be in on an editable chip, one menu
		 * row away from being the path a move commits to (agent review n2). A draft is
		 * the case the backstop is for - its staged cwd starts from the agent's own
		 * default, so the two agree by construction - and the read-only chip keeps it
		 * for the same reason: it displays, and cannot commit.
		 */
		const paneIsCloud = useCanonicalSessionsStore((state) => {
			if (!conversationId) return false;
			if (conversationId.startsWith("cloud:")) return true;
			const row = state.sessions.find((r) => r.session_id === conversationId);
			if (
				row &&
				(row.locality === "cloud" || row.host_kind === "radient_cloud")
			)
				return true;
			const d = state.drafts[conversationId];
			if (d?.computeTarget?.kind === "cloud") return true;
			for (const key of Object.keys(state.drafts)) {
				const cand = state.drafts[key];
				if (
					cand?.sessionId === conversationId &&
					cand.computeTarget?.kind === "cloud"
				)
					return true;
			}
			return false;
		});
		const paidDraft = useCanonicalSessionsStore((state) =>
			conversationId
				? state.drafts[conversationId]?.cloudPreparation
				: undefined,
		);
		const cloudWorkspaceNode = paneIsCloud ? (
			<CloudWorkspaceMenu
				disabled={!!paidDraft}
				sessionId={conversationId}
				draftKey={
					conversationId && !conversationId.startsWith("cloud:")
						? conversationId
						: undefined
				}
				upstreamSessionId={
					conversationId?.startsWith("cloud:")
						? (cloudUpstreamSessionId(conversationId) ?? undefined)
						: undefined
				}
			/>
		) : undefined;
		// A cloud pane's directory control is CloudWorkspaceMenu, never a local path:
		// leave cwdToShow undefined there so the local chip's gate stays purely "is a
		// directory KNOWN" while cloudWorkspaceNode renders on its own below.
		const cwdToShow = paneIsCloud
			? undefined
			: (cwd ??
				(cwdWritePath?.kind === "move"
					? undefined
					: agentData?.current_working_directory));
		// Admission can retire the staged row before the first spend snapshot.
		// Keep the same reading through that gap, scoped to the opening echo;
		// never restore a claim to the editor or carry it to a different prompt.
		const takes = chatDictation?.takes;
		const openingReceipt = useRef<{
			requestId: string;
			takes: NonNullable<typeof takes>;
		} | null>(null);
		useLayoutEffect(() => {
			if (!openingRequestId) openingReceipt.current = null;
			else if (takes?.length)
				openingReceipt.current = { requestId: openingRequestId, takes };
		}, [openingRequestId, takes]);
		const draftTakes =
			takes ??
			(chatDictation?.sessionId &&
			openingRequestId &&
			openingReceipt.current?.requestId === openingRequestId
				? openingReceipt.current.takes
				: undefined);
		const shelfStatus: MessageInputProps["sessionStatus"] =
			sessionStatus ??
			(draftTakes?.length
				? { frontend: null, draft: !chatDictation?.sessionId }
				: undefined);
		// /usage opens a machine panel without a conversation. Expose only that
		// action, never the draft's command dispatcher, to the readings.
		const onViewDraftUsage = useMemo(
			() =>
				onSlashCommand
					? () => void onSlashCommand({ name: "usage", args: "" })
					: undefined,
			[onSlashCommand],
		);

		/*
		 * Track per-conversation whether each reserved chrome slot started EMPTY on
		 * Frame 1 (round 4, D1). Cached revisits mount with shelf/activity chrome
		 * already populated and must paint immediately at `opacity: 1` (zero blink),
		 * while cold unvisited switches start empty and fade in over 140ms once the
		 * live snapshot lands. Reset synchronously on `conversationId` change so a
		 * reused composer never leaks one conversation's arrival state into another.
		 */
		const shelfHasContent = Boolean(
			shelfStart ||
				paneIsCloud ||
				cwdToShow !== undefined ||
				sessionStatus?.frontend ||
				draftTakes?.length,
		);
		const chromeArrivalKey = conversationId ?? "";
		const chromeArrivalRef = useRef<{
			key: string;
			shelfStartedEmpty: boolean;
		} | null>(null);
		if (
			chromeArrivalRef.current === null ||
			chromeArrivalRef.current.key !== chromeArrivalKey
		) {
			chromeArrivalRef.current = {
				key: chromeArrivalKey,
				shelfStartedEmpty: !shelfHasContent,
			};
		}
		const shelfChromeArrived =
			reserveMetadata &&
			chromeArrivalRef.current.shelfStartedEmpty &&
			shelfHasContent;
		/*
		 * The aside attached to this session, or null.
		 *
		 * ONE subscription for what the composer itself needs — the placeholder that
		 * names the destination and the two keys that act on it — while the PANEL
		 * subscribes to the streaming text on its own. That split is deliberate: the
		 * attachment changes on the attach/detach/ask edges, whereas every
		 * `aside_delta` rewrites one stream entry, and a composer this size must not
		 * repaint per chunk of an answer it does not display.
		 */
		const aside = useAsideStore((state) =>
			asideSessionId ? (state.attached[asideSessionId] ?? null) : null,
		);
		/*
		 * The newest aside turn the adopt chord has ARMED, or null (UX round 2, U16).
		 *
		 * A ref rather than state: nothing here paints it - the panel's own notice line
		 * states the confirm - and the keydown handler is the only reader. Keyed on the
		 * turn id AND stamped with the time the confirm went up (`asideAdoptChordStep`,
		 * `ASIDE_ADOPT_CONFIRM_FLOOR_MS`), so an arm neither outlives the exchange it was
		 * shown for nor lets a reflex second press stand in for the decision; the panel's
		 * `beginAsk`/`attachAside` clear the notice it raised.
		 */
		const adoptArmedTurn = useRef<AsideAdoptArm | null>(null);
		/*
		 * THE CONFIRM IS WITHDRAWN WHEN A CONVERSATION TURN STARTS (agent review round
		 * 6, R6-5). Against an owner without the adopt queue, adopt needs an idle
		 * session (`asideAdoptReady`), so once a turn
		 * runs the second press falls through - yet the notice went on saying "Press
		 * ⌘+F again…" beside the panel's own line saying the conversation is working.
		 * Both the arm and the notice go, so the next press after the turn asks again
		 * rather than adopting on a confirm shown before the context changed.
		 *
		 * Only the notice this composer raised is cleared: the same line carries the
		 * owner's adopt refusals, which are the user's to read, not this effect's to
		 * retire.
		 */
		useEffect(() => {
			/*
			 * WITH THE QUEUE THE CONFIRM STAYS TRUE: a turn starting no longer makes the
			 * second press fall through (the owner queues it), so withdrawing the confirm
			 * would retract a sentence that is still accurate.
			 */
			if (asideAdoptQueue) return;
			if (!asideStreaming || adoptArmedTurn.current === null) return;
			adoptArmedTurn.current = null;
			const store = useAsideStore.getState();
			const sessionForAside = asideSessionId ?? "";
			if (store.attached[sessionForAside]?.notice === asideAdoptConfirm(IS_MAC))
				store.setAsideNotice(sessionForAside, null);
		}, [asideStreaming, asideSessionId, asideAdoptQueue]);
		const removeReply = useConversationInputStore((state) => state.removeReply);
		const syncInlineReplies = useConversationInputStore(
			(state) => state.syncInlineReplies,
		);
		const addAttachment = useConversationInputStore(
			(state) => state.addAttachment,
		);
		const updateAttachment = useConversationInputStore(
			(state) => state.updateAttachment,
		);
		const removeAttachment = useConversationInputStore(
			(state) => state.removeAttachment,
		);
		const replies = useConversationInputStore(
			useCallback(
				(state) =>
					conversationId
						? (state.inputByConversation[conversationId]?.replies ??
							EMPTY_REPLIES)
						: EMPTY_REPLIES,
				[conversationId],
			),
		);
		const attachments = useConversationInputStore(
			useCallback(
				(state) =>
					conversationId
						? (state.inputByConversation[conversationId]?.attachments ??
							EMPTY_ATTACHMENTS)
						: EMPTY_ATTACHMENTS,
				[conversationId],
			),
		);
		const onCredentialsStoredRef = useRef(onCredentialsStored);
		useEffect(() => {
			onCredentialsStoredRef.current = onCredentialsStored;
		});
		const [isRecording, setIsRecording] = useState(false);
		const [isPaused, setIsPaused] = useState(false);
		const [dictationElapsedSeconds, setDictationElapsedSeconds] = useState(0);
		const [dictationSilenceSkippedSecs, setDictationSilenceSkippedSecs] =
			useState(0);
		const composerTextareaId = useId();
		const storeHasDictatedDraft = useConversationInputStore(
			useCallback(
				(state) =>
					conversationId
						? Boolean(
								state.inputByConversation[conversationId]?.hasDictatedDraft,
							)
						: false,
				[conversationId],
			),
		);
		const [localHasDictatedDraft, setLocalHasDictatedDraft] = useState(false);
		const hasDictatedDraft = conversationId
			? storeHasDictatedDraft
			: localHasDictatedDraft;
		const markDictatedDraft = useCallback((destination?: string) => {
			if (destination) {
				useConversationInputStore
					.getState()
					.setHasDictatedDraft(destination, true);
			} else {
				setLocalHasDictatedDraft(true);
			}
		}, []);
		const [longTranscriptCollapsed, setLongTranscriptCollapsed] =
			useState(true);
		/*
		 * THE ACKNOWLEDGMENT THE PRESS GETS BEFORE THE RECORDER EXISTS (operator
		 * feedback via Aida, 2026-10-01: the mic "sometimes lags on click").
		 *
		 * The click path itself is cheap, measured on this fleet: 0-15 ms from
		 * the click to `getUserMedia` being called (the provider gates are
		 * already-resolved booleans and contribute 0 transport calls - 8/8
		 * cycles), and ~1-4 ms from the resolved stream to a started recorder.
		 * The wait is the acquisition: 5-25 ms warm, but 830 ms to over 2.6 s
		 * cold, because a session's first `getUserMedia` pays the capture-device
		 * setup. NOTHING used to change on screen during that window, so the
		 * press read as dropped. This flag is set synchronously inside the
		 * press's own handler (before any await), so React's discrete-event
		 * flush commits it in the click's own frame, and cleared in the same
		 * commit that turns `isRecording` on - or when the attempt settles
		 * (release/abort/failure), so it cannot outlive its attempt.
		 */
		const [isPreparing, setIsPreparing] = useState(false);
		const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
		/*
		 * THIS COMPOSER'S OWN DICTATION, and the conversation's may be somebody
		 * else's (bug 2).
		 *
		 * `isTranscribingOwn` is the take THIS mount is sending. `isTranscribing` -
		 * derived below, and the value every surface already reads - is true when
		 * this mount is transcribing OR when another composer holds a dictated send
		 * for this conversation that has not finished. That is what makes a return
		 * to the origin mid-flight show the busy face in the same frame: an idle box
		 * with a live mic is the state that let a second press start a second take
		 * over a send already in flight.
		 */
		const [isTranscribingOwn, setIsTranscribingOwn] = useState(false);
		/*
		 * THIS MOUNT'S NAME AMONG THE COMPOSERS OF ONE CONVERSATION.
		 *
		 * The busy face above must not fire on the very instance that owns the
		 * intent - its own `isTranscribingOwn` already covers that - and a remounted
		 * composer has to be distinguishable from the dead one whose send is still
		 * being delivered, because the two are the same `conversationId` and only
		 * one of them may show the cap. A ref, so a remount is a new value by
		 * construction.
		 */
		const instanceId = useRef<string>(crypto.randomUUID());
		const dictatedIntent = useDictatedSendStore((state) =>
			conversationId ? state.intents[conversationId] : undefined,
		);
		const isTranscribing =
			isTranscribingOwn ||
			(dictatedIntent !== undefined &&
				dictatedIntent.owner !== instanceId.current);
		/*
		 * "SEND RECORDING": stop, transcribe and submit in one press. The phase is
		 * the whole of that step (`composer-slots.ts`), and slot B holds its busy
		 * face from the press until the submit settles or fails - it never shows
		 * Stop in between, because the box emptying on a send is exactly what would
		 * flip a Send into a Stop under a double click.
		 */
		const [sendRecordingPhase, setSendRecordingPhase] =
			useState<SendRecordingPhase>("idle");
		/*
		 * What the press captured: the draft as it stood, so the check after the
		 * transcript lands can tell "the box holds exactly draft + transcript" from
		 * "the user typed while the words were in flight". `transcript` is null
		 * until a usable one arrives.
		 */
		const dictatedSendRef = useRef<{
			draftAtPress: string;
			/** Expected live draft as post-press chunked segments append without user edits. */
			expectedDraft: string;
			/** Cumulative transcript text emitted after "Send recording" was pressed. */
			postPressTranscript: string;
			/** Post-press chunks buffered while away so `deliverAway` writes + checks atomically. */
			awayTranscript: string;
			/** Latched true if the user manually edited the draft while chunks were in flight. */
			draftEdited: boolean;
			/** True when the box held non-dictated typed text before "Send recording" was pressed. */
			hadTypedDraftAtPress: boolean;
			transcript: string | null;
			/**
			 * The conversation-wide record this press armed (`dictated-send.ts`), or
			 * null on a host that did not opt in - where the press keeps today's
			 * mount-bound behaviour and nothing leaves after an unmount.
			 */
			intentId: string | null;
			/** The conversation the press belonged to, captured at the press. */
			originId: string;
		} | null>(null);
		/*
		 * WHETHER THIS TREE IS STILL THE MOUNTED ONE - read from a callback that can
		 * fire after the unmount, which is exactly the case bug 2 is about.
		 *
		 * `onstop` is a recorder event, not a React event: a take stopped by the
		 * press's release can deliver its blob after the panel was replaced, and an
		 * effect cannot tell a callback that. The mount effect re-arms on a remount,
		 * so React's double-invoke cannot leave the flag false for good.
		 */
		const mountedRef = useRef(true);
		useEffect(() => {
			mountedRef.current = true;
			return () => {
				mountedRef.current = false;
			};
		}, []);
		/*
		 * THE CONVERSATION THIS MOUNT ADDRESSES, read at the moment a transcript
		 * lands: a host that keeps one composer mounted and re-points it at another
		 * conversation (the jsdom harness, and any future host that reuses the box)
		 * has the same problem as a remount - the words must not go to the
		 * conversation now in the prop.
		 */
		const conversationIdRef = useRef(conversationId);
		conversationIdRef.current = conversationId;
		/*
		 * THE TAKE'S OWN DOOR, for a recorder event that can outlive this tree (bug
		 * 2's shape (c)): an `onstop` delivered after the panel was replaced has no
		 * `audioBlob` state to land in and no effect left to send it, so it calls the
		 * transcription directly. Declared with the takes it serves - a closure that
		 * read a `const` declared further down would be a TDZ error the first time it
		 * fired, which is the kind of defect a test only finds if it fires.
		 */
		const transcribeTakeRef = useRef<(take: Blob) => void>(() => {});
		/*
		 * THE TAKE THAT OUTLIVED ITS FAILURE (#1087), AND THE ROW THAT SPEAKS FOR IT.
		 *
		 * A take lands in `audioBlob` and is sent once; the effect below sends a take
		 * once per (blob, nudge) pair, so a failed attempt used to leave the recording
		 * sitting in state with nothing able to reach it - the user's speech, kept but
		 * unreachable, and the only way back was to record again. `dictationFailure`
		 * holds what the row under the box shows: the sentence, and whether that
		 * sentence's Retry may exist. Both come from ONE decision (`retakeOfferFor`),
		 * so a state that offers nothing and a sentence that offers a Retry can no
		 * longer be different failures. `dictationRetry` is the nudge that re-arms the
		 * one send effect: a retry is the first attempt's own path, never a second send
		 * path beside it.
		 *
		 * Everything is cleared when the take is retired - a new recording, a success,
		 * a discard - so the offer cannot outlive the recording it describes.
		 */
		const [dictationFailure, setDictationFailure] = useState<{
			message: string;
			retry: boolean;
		} | null>(null);
		const [voiceLockNotice, setVoiceLockNotice] =
			useState<VoiceLockNotice | null>(null);
		const [dictationRetry, setDictationRetry] = useState(0);
		/*
		 * WHAT HAS ALREADY BEEN SENT, and why it is a ref rather than a dependency.
		 * `handleSendAudio` is re-created whenever the text writer's identity moves
		 * (`appendTranscriptText` follows the conversation), which happens
		 * on renders this composer does not control. The auto-send effect lists it
		 * because the send IS that callback's, so identity churn alone used to re-fire
		 * a send whose take was still in state. Measured on the #1087 rig: one failed
		 * dictation produced TWO full retry bursts 115 ms apart - six upstream attempts
		 * where three were owed - and the second burst hid the retained-take offer for
		 * as long as it ran. A take is therefore sent once per (blob, nudge) PAIR,
		 * which is what the effect's trigger actually means.
		 */
		const sentTakeRef = useRef<{ blob: Blob; attempt: number } | null>(null);
		/*
		 * THE BURST BELONGS TO THIS COMPOSER (#1087 review round 1, F4). A retry
		 * burst outlives neither the surface that started it nor a newer take: the
		 * controller is aborted on unmount and whenever another send begins, so the
		 * remaining attempts are not issued into a component nobody is watching.
		 */
		const transcriptionAbortRef = useRef<AbortController | null>(null);
		useEffect(
			() => () => {
				/*
				 * A DICTATED SEND'S BURST OUTLIVES THE COMPOSER (bug 2). The abort exists so a
				 * retry burst is not issued into a component nobody is watching; an armed
				 * dictate is the one case where somebody IS still watching - the origin's
				 * draft, and the sender this module keeps registered - and aborting here
				 * threw away the take that the whole feature exists to finish. Bounded at
				 * three attempts either way (`TRANSIENT_TRANSCRIPTION_ATTEMPTS`).
				 */
				if (!dictatedSendRef.current?.intentId)
					transcriptionAbortRef.current?.abort();
			},
			[],
		);
		/*
		 * The hint Enter's refusal shows (UX round 3 U13). A countdown, not a toggle,
		 * so it cannot outlive the moment it explains.
		 */
		const [noProviderHint, setNoProviderHint] = useState(false);
		/*
		 * EVERY refused press, counted (design round 1, D5). Keying the five-second
		 * window on the boolean let a second Enter inside it change nothing on
		 * screen; keyed on the count, each press restarts the window and re-keys the
		 * block line's fix control, which replays its one-shot cue.
		 */
		const [refusedPresses, setRefusedPresses] = useState(0);
		useEffect(() => {
			if (refusedPresses === 0) return undefined;
			setNoProviderHint(true);
			const timer = window.setTimeout(() => setNoProviderHint(false), 5000);
			return () => window.clearTimeout(timer);
		}, [refusedPresses]);
		const mediaRecorderRef = useRef<MediaRecorder | null>(null);
		const recordingStreamRef = useRef<MediaStream | null>(null);
		const longDictationRef = useRef<LongDictationController | null>(null);
		const finishingLongDictationRef = useRef<LongDictationController | null>(
			null,
		);
		const audioChunksRef = useRef<Blob[]>([]);
		const [platform, setPlatform] = useState("");
		/*
		 * When the current alert text appeared, for the read dwell above.
		 *
		 * A ref and not state: it is read inside an event handler and must never
		 * itself cause a render, least of all a render of the composer on every
		 * keystroke. Keyed on the message so a SECOND failure restarts the dwell -
		 * new text the user has not read yet, even though the region never
		 * unmounted.
		 */
		/*
		 * What the refusal's own adoption could not hand back.
		 *
		 * Set by the adoption effect below and only when the halves of the refused

		/*
		 * Timestamp of the last alert render, so an edit that answers the notice is
		 * only allowed to dismiss it after the user has had a chance to read it (see
		 * the dwell check on the composer's change handler).
		 */
		const alertShownAt = useRef(0);
		useEffect(() => {
			const message = sendError?.message;
			alertShownAt.current = message ? Date.now() : 0;
		}, [sendError?.message]);
		/*
		 * NO LOCAL NOTICE STATE LIVES HERE ANY MORE.
		 *
		 * This component used to keep three of its own: the confirmation of a discard
		 * ("Message discarded."), the sentence about the half of a refused payload that
		 * could not be adopted, and "One message at a time - the current message is
		 * still on its way." Every one of them existed because the composer could not
		 * see the state it was describing. The message comes back to the box and the
		 * sentence comes from the failure itself (`composerAlert` below), so there is
		 * nothing left here to keep.
		 */

		/*
		 * THE PROBE IS THE HOST'S READ NOW (see `recordingProbe` on the props): it
		 * used to be `useRadientCredentialProbe()` here, a react-query read that
		 * made a provider a mount requirement for every document. The chat reads
		 * it in `chat-content.tsx`; the absent case reads as "no key" and the
		 * neutral block (design round 2, D7).
		 *
		 * AND IT CARRIES THE COPY'S OWN CLASS (issue #674; design round 1, D1):
		 * `canUseRadientSpeech` is the shared session-first capability and
		 * `speechBlock` is the account read's class for the disabled tooltip —
		 * the sign-in sentence is reachable only when the account read ANSWERED
		 * no, never for an outage or an in-flight read.
		 */
		const { canUseRadientSpeech, speechBlock } = recordingProbe;
		const canEnableRecordingFeature =
			chatDictation?.available ?? canUseRadientSpeech;

		/*
		 * ONE MICROPHONE, TWO INPUT MODES (design spec `voice-composer/SPEC.md` §3).
		 *
		 * While session voice holds the slot, the rig's own page owns the
		 * microphone: two capture paths would double-send, and dictation would be
		 * heard by voice as well. So dictation is OFF - announced with
		 * `aria-disabled` rather than the `disabled` attribute, so the control keeps
		 * focus and its tooltip (the repo's established disabled mic is `disabled`,
		 * but a disabled button answers no hover and carries no reason).
		 *
		 * A HOLDER IN ANOTHER SESSION BLOCKS IT HERE TOO: that rig is still
		 * listening, so this window's recorder would be a second one on the same
		 * machine.
		 *
		 * THE SLOT IS READ FROM THE STORE, not through `useVoiceStatus`: this
		 * composer mounts in documents with no QueryClient (the mini view, the
		 * agents composer), and that hook's `useQuery` throws there. The store is
		 * filled by the app's one `QwenVoiceController`; with no controller, nothing
		 * holds the slot and dictation is untouched.
		 */
		const voiceCapable = useVoiceCapability();
		const voiceHolder = useVoiceStore((s) => s.active?.session_id ?? null);
		/*
		 * PAUSED RELEASES THE MICROPHONE. Pause closes main's hidden voice page, so
		 * voice no longer owns the microphone and dictation is usable again - the
		 * escape the spec's own tooltip names.
		 */
		const voicePaused = useVoiceStore((s) => s.rig?.paused === true);
		const voiceSessionId = entitySessionId(conversationId);
		const voiceOnHere = Boolean(
			voiceCapable && voiceSessionId && voiceHolder === voiceSessionId,
		);
		const voiceElsewhere = Boolean(
			voiceCapable && voiceHolder && voiceHolder !== voiceSessionId,
		);
		const voiceBlocksDictation =
			(voiceOnHere || voiceElsewhere) && !voicePaused;
		const dictationOff = voiceBlocksDictation
			? dictationOffReason(
					voiceOnHere,
					voiceHolder ? voiceSessionTitle(voiceHolder) : null,
				)
			: undefined;

		/*
		 * The reason the control is off, from the one copy table the five speech
		 * surfaces share (`@shared/lib/speech-gate`). It is rendered only on the
		 * disabled arm, and `sign-in` is unreachable for a signed-in reader by
		 * construction now (issue #674; design round 1, D1): only an ANSWERED
		 * "no account" or a refused credential earns that sentence — neither an
		 * outage, an in-flight read, nor a feature negotiation that has not
		 * answered (design round 2, D6) does.
		 */
		const recordingUnavailableReason = chatDictation?.noProvider
			? t("ui.chat.session_spend.dictation.unavailable")
			: speechUnavailableReason("recording", speechBlock);

		/*
		 * Whether the empty-chat prompt belongs in the band.
		 *
		 * Derived here rather than written into the JSX so the wrapper below does not
		 * have to repeat the condition three times: the wrapper is always rendered and
		 * only the prompt's presence is conditional. See the wrapper's own comment for
		 * why that matters (QA round 1, Q4 - focus dropped to `<body>` when a press on
		 * the plan chip narrowed the column across `isSmallView`).
		 *
		 * Above the suggestion sample because that sample is drawn for the prompt's
		 * own mount rather than at the top of the composer's render: a resumed session
		 * that is never empty must not consume the opening sample the first empty chat
		 * of the session is pinned to.
		 */
		/*
		 * THE EMPTY BAND: one fact with two consumers, so one expression. On an
		 * empty, settled chat the splash above the composer claims the column's free
		 * height (`grow`) and centres the greeting and chips inside it; the composer
		 * itself stays docked at the band's foot in every state (§G2), which is what
		 * keeps the first send from moving it.
		 */
		const bandCentred =
			!transcriptless && messages.length === 0 && !isHydrating;

		/*
		 * THE SPLASH IS NOT GATED ON THE COLUMN'S WIDTH (design round 2, D22).
		 *
		 * It was `bandCentred && !isSmallView`, and `isSmallView` is the column's
		 * `< 550` flag. That gate deleted the mark, the greeting and all four chips
		 * exactly where §H says they must survive: "Every width keeps them (D13/U12):
		 * at 800x600 the chips stack onto two rows inside the 640 column, the mark and
		 * greeting stay, and nothing is dropped. This is the one place the redesign
		 * must not degrade."
		 * THE 640 IN THAT QUOTE IS THE REDESIGN'S MEASURE, which the operator
		 * restored to 900 on 2026-09-26 (`branding.md` § 7); §H's rule — nothing is
		 * dropped at any width — is what this gate protects, and the rule is
		 * width-agnostic. The reviewer's frame is 960x673 with the canvas docked,
		 * where the chat column sits at its 480px floor (§I) - 480x673 of room for a
		 * 32px mark, a two-line greeting and two rows of chips - and the screen drew
		 * the composer and nothing else.
		 *
		 * `isSmallView` is NOT the wrong flag, it was the wrong QUESTION for this
		 * decision: it also drives the composer's own narrow variants (paddings, icon
		 * sizes, chip spacing), which are correct and stay. The column can never be
		 * narrower than §I's 480px floor, so there is no width at which the splash has
		 * nowhere to go, and the splash's own parts already have narrow forms - the
		 * chips wrap because `MeasuredSuggestionStack` measures what fits.
		 */
		const showEmptyChatPrompt = bandCentred;

		/*
		 * THE MODEL THE QUOTA NOTICE IS ABOUT (review R1-M1 / Q3): the pane's own
		 * pick, which is what the next send will use, and only when the pane has
		 * none does the hook fall back to the machine default.
		 *
		 * The pair is the CHIP'S own source (`effective_model ?? selected_model`),
		 * read the same way `useSlashCompletion` reads it a few lines below, so
		 * the line and the chip cannot name different models. A new-conversation
		 * pane's pick deliberately does not write the default
		 * (`destination-pickers.tsx`), which is exactly why the default alone was
		 * the wrong account to check.
		 */
		const quotaNoticeSelection = useMemo(() => {
			const model =
				sessionStatus?.frontend?.effective_model ??
				sessionStatus?.frontend?.selected_model ??
				null;
			return model
				? { provider: model.provider, model_id: model.model_id }
				: null;
		}, [sessionStatus]);

		/*
		 * The empty chat's sample, drawn once and HELD for this composer's mount.
		 *
		 * A ref rather than the memo's deps, because `showEmptyChatPrompt` is not "a
		 * new chat": the canvas opening or the column crossing `isSmallView` flips it
		 * too, and re-running the draw there re-sampled the row under the reader's
		 * eye - by then the session's pin is consumed, so the second draw is a random
		 * four replacing the four being read (review round 1, R3). The mount is the
		 * unit that owns the sample in both directions: a genuinely new empty chat is
		 * a new identity, and the chat page keys the panel on that identity
		 * (`chat-page.tsx`), so a new chat remounts this composer and draws again.
		 *
		 * The draw still happens during render, and still only while the prompt is
		 * shown: a resumed session that is never empty must not consume the opening
		 * sample the first empty chat of the session is pinned to. Holding it also
		 * keeps the array identity stable across a gate flip, so
		 * `MeasuredSuggestionStack` does not re-measure for unchanged content.
		 */
		const heldSample = useRef<readonly WithoutParams[] | null>(null);
		const suggestions = useMemo(() => {
			if (!initialSuggestions || initialSuggestions.length === 0) return [];
			/*
			 * Nothing is sampled while the prompt is hidden, and the session's FIRST
			 * draw is the pool's head, which is what makes a committed frame of this
			 * surface reproducible (`composer-suggestions.ts` has the whole
			 * argument).
			 */
			if (!showEmptyChatPrompt) return [];
			if (heldSample.current === null) {
				heldSample.current = sampleSuggestions(initialSuggestions);
			}
			return heldSample.current;
		}, [initialSuggestions, showEmptyChatPrompt]);

		/*
		 * The chip LABELS, resolved at the render that draws them: the sample above
		 * holds keys so a draw is locale-independent, and `t()` here is what makes
		 * the same four chips follow a language switch. Memoized on the sample and
		 * the locale so the measured stack sees a new array only when one of them
		 * changes - a fresh array per render would re-run its measurement.
		 */
		// biome-ignore lint/correctness/useExhaustiveDependencies: `t()` reads the locale store directly, so `locale` is not referenced in the body - it is the dependency that RE-RUNS this memo when the language changes. Dropping it would leave the four chips in the previous language until the sample itself changed.
		const suggestionLabels = useMemo(
			() => suggestions.map((key) => t(key)),
			[suggestions, locale],
		);

		// Node-valued callback refs follow conditional splash remounts; a stable
		// suggestion sample does not imply that the measured DOM is still alive.
		const [band, setBand] = useState<HTMLDivElement | null>(null);
		const [splash, setSplash] = useState<HTMLDivElement | null>(null);
		const [foot, setFoot] = useState<HTMLDivElement | null>(null);

		/*
		 * ---------------------------------------------------------------------
		 * The inline credential capture (§1-§9 of the design document)
		 * ---------------------------------------------------------------------
		 *
		 * THE VALUE LIVES HERE AND NOWHERE ELSE. `payloadsRef` is the map §6
		 * specifies — `{ index, key, value, marker }` keyed by the marker's index —
		 * held in a REF rather than in React state, because state is what gets
		 * serialised: `conversation-input-store` persists to localStorage and the
		 * draft mirror rides on it, so a value that reached either would land on
		 * disk. The buffer carries mask cells and, after Enter, a marker; neither
		 * carries a byte of the secret.
		 *
		 * `capture` is state as well as a ref: the overlay and the notice line have
		 * to repaint as the mode changes, and the ref is what the event handlers read
		 * so a handler built for one render cannot act on a stale capture.
		 *
		 * `unredactedChars` is the disclosure for characters in the box that came from
		 * a credential gesture as plain text. Esc wrote them until 2026-10-22 and does
		 * not any more (§5); the remaining writer is the locked-run undo, which hands
		 * back characters the operator typed UNMASKED and that were already in the
		 * draft. A draft an older build persisted after an Esc is re-raised on arrival.
		 */
		/*
		 * THE STATE A FIRST ESC WAS HELD OVER, or `null` (see `escapeHolds`): the buffer
		 * and the held value together, compared field by field.
		 *
		 * Not a flag: a flag survives a typed character, so the operator's first Esc after
		 * resuming would discard without the warning. Not the `Capture` object: caret
		 * syncs rebuild it with the same contents, which would silently drop the hold.
		 * Not the buffer alone: every cell is the same bullet, so a backspace-and-retype
		 * of a different character leaves it byte-identical. The pair changes on every
		 * edit to the span and on nothing else. In-memory only, like `Capture.value`.
		 */
		const [escapeHeldOver, setEscapeHeldOver] = useState<{
			buffer: string;
			value: string;
		} | null>(null);
		/*
		 * A transient line after the second Esc, so a reflexive double-press does not
		 * land on a box that silently lost its secret (design review round 1, D2). It
		 * names no value and no length, and the next edit retires it (keyed on the
		 * buffer it was raised over, the same way the hold is).
		 */
		const [discardedOver, setDiscardedOver] = useState<string | null>(null);
		const [capture, setCaptureState] = useState<Capture>(IDLE_CAPTURE);
		const captureRef = useRef<Capture>(IDLE_CAPTURE);
		const setCapture = useCallback((next: Capture) => {
			captureRef.current = next;
			setCaptureState(next);
			/*
			 * THE HOLD ENDS WITH THE CAPTURE, on every route (agent review round 1,
			 * R1-1). Mint, send, a whole-buffer replacement and a conversation switch
			 * all leave typing through here; a hold left standing would re-light on a
			 * later capture that reached the same buffer and value, raising "still
			 * masked" before any Esc and turning the first press into an unwarned
			 * discard.
			 */
			if (!isTyping(next)) setEscapeHeldOver(null);
		}, []);

		const escapeIsHeld = useCallback(
			(buffer: string, held: Capture): boolean =>
				escapeHeldOver !== null &&
				escapeHeldOver.buffer === buffer &&
				escapeHeldOver.value === held.value,
			[escapeHeldOver],
		);
		const payloadsRef = useRef(new Map<number, CredentialPayload>());
		const nextIndexRef = useRef(1);
		/*
		 * §5's disclosure, held as the COUNT of characters it is about AND the buffer
		 * those characters are in, rather than as the sentence or as a bare number.
		 * The sentence itself stays one authority (`unredactedNotice`).
		 *
		 * THE TEXT IS THE OTHER HALF, and round 3 is why (UX round 3, U12; code review
		 * round 3, MINOR 1). A count on its own is a claim somebody else can invalidate:
		 * the sentence says "N characters are now PLAIN TEXT in the composer", and after
		 * the operator's very next Backspace the box holds fewer than N — while the
		 * number was still written to the draft WITH the new text on every keystroke, so
		 * a reload brought the false sentence back (measured: four backspaces left the
		 * notice claiming 11 characters over a 7-character remnant, and a cleared box
		 * re-persisted the stale 7 under nine characters of ordinary prose). Pairing the
		 * count with the text it describes makes "does this draft disclose anything" a
		 * DERIVATION rather than a second fact to keep in step: the disclosure stands
		 * only while the box still holds that text, so ANY edit retires it and the
		 * rendered sentence and the persisted count fall together, in one rule, instead
		 * of one of them going stale in one direction (`setCurrentInput` zeroes it for an
		 * EMPTY value; this is the half that covers every other edit).
		 *
		 * A ref beside the state for the same reason `captureRef` exists: the
		 * CANCEL that produces this number writes it in the same tick as the buffer
		 * (`applyCapture` → `persistDraft`), and a closure still reading the render
		 * it was built in would persist the previous count — or none — which is
		 * exactly the class of defect design round 2's D2 filed.
		 */
		const [disclosure, setDisclosureState] =
			useState<UnredactedDisclosure | null>(null);
		const disclosureRef = useRef<UnredactedDisclosure | null>(null);
		const setDisclosure = useCallback((next: UnredactedDisclosure | null) => {
			disclosureRef.current = next;
			setDisclosureState(next);
		}, []);
		/*
		 * THE CLEAR'S OWN SENTENCE, ON THE NOTICE LINE (UX round 1, U2).
		 *
		 * State rather than a derivation because there is nothing left in the buffer to
		 * derive it from: the reference is gone, and only the toast used to say so. The
		 * pair is the disclosure's — a value, a ref that always matches it, and a setter
		 * that writes both — for the same reason: the retirement effect below compares
		 * against the BUFFER the sentence describes, and a closure reading render state
		 * would compare against an older one and retire a sentence that is still true.
		 */
		const [clearedReference, setClearedReferenceState] = useState<{
			key: string;
			/** The composer-local ordinal the chip's face carries: what correlates the two channels (UX round 3, U16). */
			index: number;
			over: string;
		} | null>(null);
		const clearedReferenceRef = useRef<{
			key: string;
			index: number;
			over: string;
		} | null>(null);
		const setClearedReference = useCallback(
			(
				next: {
					key: string;
					index: number;
					over: string;
				} | null,
			) => {
				clearedReferenceRef.current = next;
				setClearedReferenceState(next);
			},
			[],
		);
		/*
		 * The disclosure AS IT APPLIES TO ONE BUFFER: 0 unless this is the text the
		 * count describes. Every writer of the draft asks THIS — including the
		 * keystroke path inside `useMessageInput`, which asks it about the value it is
		 * about to persist — so a count can never be written with text it does not
		 * describe (UX round 3, U12's repro B, which persisted `unredactedChars: 7`
		 * beside `just some prose`).
		 */
		const disclosureOver = useCallback(
			(buffer: string) =>
				unredactedOverBuffer(disclosureRef.current, buffer) ?? 0,
			[],
		);
		/*
		 * The buffer the CAPTURE itself last wrote, so a whole-buffer replacement can
		 * be told apart from the capture's own edit (see the teardown effect below).
		 * A ref rather than a derivation: the two writers land in one React commit,
		 * and the question is only ever "did the capture put this text here?".
		 */
		const captureOwnedBuffer = useRef<string | null>(null);
		/*
		 * The token an Esc cancel just left inert in the buffer (§5).
		 *
		 * It is what keeps the SUBMIT seam from reading the inert token as the
		 * `/credential` COMMAND: the words the operator writes after a cancel are their
		 * prose, and the dispatcher used to take them as the command's argument and
		 * strip them out of the box (QA round 1, Q2; UX round 2, U9). Held as the
		 * cancel's own arrival offset and text, so it stops applying the instant an
		 * edit moves the token (`holdsCancelledToken`).
		 */
		const cancelledToken = useRef<CancelledToken | null>(null);
		/*
		 * The token the PICKER wrote into the box, as the run text a later draft still
		 * contains, or `null`. The counterpart of `cancelledToken` for the other
		 * gesture that makes a word the dispatcher's: a pick is a command wherever it
		 * sits (the operator's own rule), and nothing in the buffer's TEXT distinguishes
		 * a token the picker inserted from one typed by hand — so the record is the
		 * distinction, taken where the pick happens.
		 */
		const pickedToken = useRef<string | null>(null);
		/*
		 * The credential run a PASTE brought in, and its word (QA round 6, Q-1).
		 *
		 * The third provenance, and the one that had no record at all: the typed capture
		 * arms for typing and the picker records its own write, but a pasted
		 * `/credential <secret>` arrives with neither, sits in the box in the clear, and
		 * `Esc` afterwards changes nothing — so one keystroke after the paste the in-word
		 * forms reached the model. It is a record of its own rather than a re-widening of
		 * the boundary, because the two drafts it separates are not look-alikes:
		 * `the docs/credential rotation policy is stale` was never pasted, and stays prose.
		 */
		const pastedRun = useRef<{ word: string; run: string } | null>(null);
		/*
		 * The draft a LOCKED run consumed, and what the undo owes the user (UX round 1, U3).
		 *
		 * The words after a locked word are the command's ARGUMENT: the dispatcher strips
		 * them, so they are neither run nor stored, and the splice removed them from the
		 * box. What the user has left is a shorter sentence and no way to the words —
		 * `Command+Z` in a textarea is the platform's own undo, which knows nothing about
		 * a value the component wrote (`undo-after.png`). So the one press that can take a
		 * secret out of a draft keeps the draft it took it from, and `handleLockedRunUndo`
		 * puts it back on the key the note names.
		 *
		 * `text` IS THE AUTHOR'S OWN CHARACTERS, not the buffer's mask cells (UX round 2,
		 * U8): `unredactedBuffer` replaces a live mask with the value it stands for, because
		 * a restore that put the bullets back would be a box that LOOKS recovered and holds
		 * nothing — the characters stand for no value any more, the capture died with the
		 * run, and the next thing the user types lands in plain text beside them. A mask the
		 * app cannot keep is worse than no undo at all, because the user stops looking for
		 * the value.
		 *
		 * THE RECORD IS RETIRED BY EVENTS, NOT BY CONTENT (code review round 2, MINOR 1).
		 * The first form restored only while the box still equalled what the run left there,
		 * so a later send, an edit that returned the box to the same text, or a conversation
		 * switch left it armed to hijack the platform's own `⌘Z` for a state the user had
		 * left behind. It is cleared on the first edit of the box, on a send, and on a
		 * conversation change, and it is spent by its own press.
		 */
		const lockedRun = useRef<{
			/** The draft as the user typed it, with any live mask unredacted. */
			text: string;
			caret: number;
			/**
			 * HOW MANY CHARACTERS THE RUN TOOK — its argument, the span the receipt's own
			 * sentence names — which is what the undo hands back and what the notice it
			 * raises counts (review round 3, MAJOR 1). It is the dispatcher's own reading of
			 * the argument (trimmed at its edges), which is the closest thing to an exact
			 * count available at this seam.
			 */
			plain: number;
		} | null>(null);
		/*
		 * Set when a submit has succeeded, so the payload map is retired with the
		 * BUFFER rather than ahead of it. Clearing the map first left a window in
		 * which the raw `[Credential #1, 19 chars]` painted un-pilled and an Enter
		 * sent a citation nothing backed any more (code review round 1, MINOR-5).
		 */
		const retirePayloads = useRef(false);
		/*
		 * The COMMIT that makes the retirement effect below look at `retirePayloads`
		 * again when the box itself has not changed (review round 3, F11). An
		 * off-record aside empties the box at the press and is answered seconds later,
		 * so the request is written in a commit where `newMessage` is unchanged - and a
		 * ref alone never re-runs an effect, which left the consumed credential values
		 * in memory until the next edit, longer than §9.5 intends. Bumped with every
		 * request; its value means nothing, only that it moved.
		 */
		const [retireRequest, setRetireRequest] = useState(0);
		/*
		 * The names the session's store already holds, for the key guard (§8).
		 *
		 * Fetched when the capture ARMS and cached, because the desktop contract is
		 * asynchronously reachable while minting at Enter must stay synchronous —
		 * and a failed or still-running fetch must not block minting, so the mint
		 * consults whatever is cached and always unions this composer's own
		 * in-flight keys (design §7.2). Empty is the honest degrade: it narrows the
		 * collision guard to probability rather than failing a capture whose secret
		 * has already left the buffer.
		 */
		const sessionNamesRef = useRef<string[]>([]);
		const fetchedNamesFor = useRef<string | undefined>(undefined);
		/*
		 * The session a store can reach, or `undefined` for a draft pane.
		 *
		 * `sessionStatus` IS NOT THE QUESTION — its `draft` flag is (UX round 2, U8;
		 * QA round 2, Q5). The page supplies a status object for BOTH cases: a live
		 * session and a New-chat pane reading `sessions.preview` (`draft: true`,
		 * `chat-page.tsx`), because the status strip renders the draft's own readings
		 * from the preview. Testing the object for truthiness therefore answered "yes,
		 * there is a session" on exactly the pane where there is not one, and the
		 * composer stored against the pane's own non-session id: `desktopRequestSchema`
		 * refuses it locally (a session id must be twelve hex digits) with a 422 that
		 * never reaches the wire, the composer reads that 4xx as a store refusal, and
		 * the operator's FIRST message in a new chat arrived at the model as
		 * `[credential NOT stored — its value did not survive]` with a warning toast
		 * after the fact. Measured three times over three lanes: no
		 * `POST …/credentials` on the wire, an empty session store, and no child ever
		 * seeing a value — while the in-process pin passed, because it mounts the
		 * composer with no status object at all.
		 *
		 * `draft` is the authoritative "no session yet" signal, and it is the page's
		 * own: it is set in the two branches that have no `sessionId` and nowhere
		 * else. Absent (a live session, or the legacy path) means the pane can store
		 * directly.
		 */
		const credentialSessionId =
			sessionStatus && !sessionStatus.draft ? conversationId : undefined;

		/*
		 * The submit seam (§9): store what the text cites, then rewrite every
		 * citation.
		 *
		 * ORDER IS THE WHOLE OF IT. The citation the model receives is written from
		 * the store's ANSWER, so the model is never handed a name nothing holds —
		 * and a marker the user backspaced away is not cited, so its secret is never
		 * stored (the same rule that drops an uncited image).
		 *
		 * The value never touches the outgoing text: the citation names the key and
		 * states that its value cannot be read. That is the entire point of the
		 * substitution, and `substituteCredentials` is the one authority for its
		 * wording, shared with the tests.
		 */
		const storeCitedCredentials = useCallback(
			async (
				text: string,
				/*
				 * The session to store into, defaulting to the pane's own. The argument
				 * exists for ONE caller — the send that is creating the session — which
				 * has the id only inside the seam (`beforeAdmission`) because the create
				 * happens between the composer and the transport (UX round 1, U2).
				 */
				sessionId: string | undefined = credentialSessionId,
			): Promise<{
				text: string;
				stored: string[];
				refused: string[];
				unconfirmed: string[];
			}> => {
				/*
				 * Materialised ONCE, because the submit walks the map more than once (the
				 * cited set, the unbacked markers, the rewrite) and a `Map.values()`
				 * iterator answers only the first walk.
				 */
				const listed = [...payloadsRef.current.values()];
				const cited = citedPayloads(text, listed);
				/*
				 * AN UNBACKED MARKER IS A REASON TO RUN, WITH NO STORE CALL BEHIND IT
				 * (design round 2, D2 + UX round 2, U11). A restored draft's marker is
				 * part of a NORMAL message — nothing is stored for it, because its value
				 * did not survive — but the model must still not receive the
				 * composer-local `[Credential #N, M chars]`, so the rewrite has to
				 * happen exactly as it does for a citation. Without this the early
				 * return sent the bare marker verbatim, which is the silent failure
				 * `substituteCredentials` exists to remove.
				 */
				if (cited.length === 0 && unbackedMarkers(text, listed).length === 0)
					return { text, stored: [], refused: [], unconfirmed: [] };
				/*
				 * ONE MAP, because the map IS the per-payload fate: the rewrite below takes
				 * exactly this value, so the citation the model receives and the two notices
				 * the operator reads cannot disagree about what happened to a credential.
				 */
				const fates = new Map<number, CredentialFate>();
				const stored: string[] = [];
				/*
				 * EVERY CITED CREDENTIAL RESOLVES AT ONCE, and that is not an optimisation.
				 * One credential that nothing ever answers costs up to 35 s of dead wait
				 * (the arithmetic is at `CREDENTIAL_STORE_TIMEOUT_MS`), and the loop this
				 * replaces awaited that PER PAYLOAD — so the operator's own two-key message
				 * would have parked the composer behind ~70 s and a four-key one behind
				 * ~2.3 min, all of it inside `beforeAdmission`. The ops are independent (one
				 * key each, one idempotent verb, one session), so N citations now cost one
				 * resolution rather than N (code review round 1, MINOR-1).
				 *
				 * `resolveCredentialStore` is the whole decision table for one credential —
				 * attempt, re-issue, positive-witness read — so the ordering that matters is
				 * in one place rather than spread across a loop body.
				 */
				const verdicts = await Promise.all(
					cited.map(
						async (
							payload,
						): Promise<{
							payload: CredentialPayload;
							attempt: CredentialStoreAttempt | null;
						}> => ({
							payload,
							attempt: sessionId
								? await resolveCredentialStore(sessionId, payload)
								: /*
									 * No session to reach (a draft pane with no seam). The one case
									 * that needs no round trip, and the only one where the composer does
									 * not have to GUESS: it is holding the proof itself — there is no
									 * address to write to — so this is a confirmed non-store, not an
									 * unknown.
									 */
									{ kind: "fate", fate: "unreachable" },
						}),
					),
				);
				for (const { payload, attempt } of verdicts) {
					if (attempt === null) {
						/*
						 * NOTHING CONFIRMED EITHER OUTCOME, so the fate is `"unconfirmed"` and
						 * NOT `"unreachable"`: the value may be in the store this instant — the
						 * operator's own session is the measurement — and asserting otherwise is
						 * the lie this resolution exists to make unreachable.
						 */
						fates.set(payload.index, "unconfirmed");
						continue;
					}
					if (attempt.kind === "stored") {
						stored.push(payload.key);
						continue;
					}
					fates.set(payload.index, attempt.fate);
				}
				/*
				 * EVERY citation is rewritten, whether it stored or not — a marker left
				 * alone would send a composer-local `[Credential #1, 52 chars]` the
				 * model cannot use (`substitute_credentials`).
				 */
				/*
				 * THE LIST THE USER IS ABOUT TO LOOK AT IS THE CACHED ONE (QA round 1, Q-5),
				 * and the cache belongs to the HOST.
				 *
				 * A store that lands here used to leave `sessions.credential`'s list entry
				 * fresh for the rest of its five-minute `staleTime`, so `/credential` then
				 * mounted a picker over a list that predated the store: QA measured it
				 * rendering "No credentials stored yet." while the same route answered with the
				 * name that had just been stored, which takes the row the user opened the
				 * picker for off its own screen. The key is `desktopKeys.credentials` — the
				 * SAME one the picker reads — so the invalidation cannot drift from the read
				 * it repairs; it just happens in the host now, through
				 * `onCredentialsStored` (the chat page's callback), because the provider this
				 * used to reach for is a mount requirement the mini view's document cannot
				 * meet. Nothing is said when nothing stored: a refusal already has its own
				 * notice, and an empty store must not make the picker re-ask for the same
				 * empty list.
				 */
				if (stored.length > 0 && sessionId)
					await onCredentialsStoredRef.current?.(sessionId);
				/** The stored names behind one fate, for the two notices below. */
				const namesWith = (matches: (fate: CredentialFate) => boolean) =>
					[...fates.entries()]
						.filter(([, fate]) => matches(fate))
						.map(
							([index]) =>
								listed.find((payload) => payload.index === index)?.key ??
								`#${index}`,
						);
				return {
					text: substituteCredentials(text, listed, fates),
					stored,
					refused: namesWith((fate) => fate !== "unconfirmed"),
					unconfirmed: namesWith((fate) => fate === "unconfirmed"),
				};
			},
			[credentialSessionId],
		);

		/*
		 * THE SEND GATE'S OWN VALUE (UX round 1, U1): a DRAFT pane whose model is not
		 * resolved. `draftResolved` is absent on a pane with a session behind it - there
		 * is nothing to resolve there - so only a new chat can be gated, which is where
		 * `baseline-U2` was measured.
		 */
		const draftModelUnresolved =
			sessionStatus?.draft === true && sessionStatus?.draftResolved === false;
		/*
		 * WHAT AN ACCEPTED SEND RETIRES, in ONE place because TWO paths now ask for
		 * it: the submit's own tail, and an off-record ask's answer — which retires
		 * the payload only once the ask has been ANSWERED (see `OffRecordAsk`, and
		 * the off-record arm of the tail below). Written twice, the two would drift
		 * and the failure path would go on quietly retiring what a refusal keeps.
		 *
		 * The disclosure is retired by the same submit that sends the text it warns
		 * about (design round 2, D2's re-raise has this as its other half), which is
		 * why `setDisclosure` is a dependency of THIS callback rather than of the
		 * memo that calls it.
		 *
		 * THE STAGED CHIPS AND QUOTES ARE NOT THIS CALLBACK'S, on either path. An
		 * ordinary send's leave with its text at the echo (`clearOnce` in
		 * `use-message-input`, #479's one-payload-one-clock rule), and an off-record
		 * ask's are settled on the ask's own answer by that same hook, by identity
		 * (`clearStagedPayload`) - so what is retired here is only what the composer
		 * alone holds: the credential map, the disclosure and the locked run.
		 */
		const retireAcceptedPayload = useCallback(() => {
			/*
			 * THE MAP IS RETIRED ONCE THE STORE HOLDS THE VALUES (§9.5) AND THE BUFFER
			 * HAS STOPPED CITING THEM - the order matters, and getting it wrong was a
			 * real window: clearing the map first left the raw
			 * `[Credential #1, 19 chars]` on screen with nothing to paint it as a pill,
			 * and an Enter inside that window sent a citation no map entry backed any
			 * more (code review round 1, MINOR-5). `retirePayloads` is the request; the
			 * effect below performs it in the commit that empties the box, so the two
			 * cannot be seen apart - or, for an answered aside whose box emptied at the
			 * press, in the commit `setRetireRequest` makes here. A REFUSED send keeps the map, because the
			 * operator's unsent draft must not lose the value behind a pill they can
			 * still see, and an off-record ask keeps it until its own answer says
			 * whether the value was consumed (both are `false`-like outcomes: nothing
			 * left the machine with it).
			 */
			retirePayloads.current = true;
			setRetireRequest((request) => request + 1);
			setDisclosure(null);
			/*
			 * And the locked run's record goes with the buffer it was made from: the box a
			 * SENT message left behind is not the box that ran the command, and an undo
			 * pressed after the send used to put the consumed line back on screen (code
			 * review round 2, MINOR 1).
			 */
			lockedRun.current = null;
		}, [setDisclosure]);

		/*
		 * HOW THE BOX'S CURRENT CONTENT WAS PRODUCED (arch §4.2's `input_mode`).
		 *
		 * Two booleans over "since the box last emptied", and the emptiness is the
		 * delimiter on purpose: an accepted send clears the box, the Clear control
		 * empties it, a select-all-and-delete empties it - after any of those, the
		 * next message's provenance starts over. The alternative (stamping on the
		 * send and clear EVENTS) has to enumerate every door and gets the refused
		 * send wrong: a refusal hands the text back, and the retry of that same
		 * message is still the dictation it was.
		 *
		 * ONE value reaches the wire: `dictated` for a message only a transcript
		 * put there, `typed` for one only the keyboard did, `mixed` for both. It is
		 * never RENDERED anywhere - carried, pinned for replay, and shown to no one
		 * (a row that carries it renders exactly like one that does not).
		 */
		const sawTypingRef = useRef(false);
		const sawDictationRef = useRef(false);
		const inputModeForSend = useCallback(
			(): "typed" | "dictated" | "mixed" =>
				sawDictationRef.current
					? sawTypingRef.current
						? "mixed"
						: "dictated"
					: "typed",
			[],
		);

		/*
		 * THE SKILL VOCABULARY, READ AT THE PRESS RATHER THAN AT RENDER (issue #664).
		 * A ref, not a dep, because the composer's send memo has to be created BEFORE
		 * `useMessageInput` while the vocabulary hook is created AFTER it — the hook
		 * reads `newMessage` — so a render-time read would be one vocabulary STALE
		 * for exactly the send that follows a query landing. The effect below
		 * refreshes it whenever the answer changes, and the send reads it at call
		 * time: the vocabulary in force at the press.
		 */
		const skillNamesRef = useRef<string[]>([]);

		/*
		 * THE `$` READ'S CLIENT, ON THE LIFT'S TERMS (issue #664). The composer now
		 * mounts in documents that carry no `QueryClientProvider` (the mini view's),
		 * where `useQueryClient()` cannot be called at all — the same reason
		 * `useDesktopCapabilities` and the pickers read through this hook. The
		 * expansion's body read is IMPERATIVE (`readSkillBody` -> `fetchQuery`), so
		 * `enabled: provided` is not expressible there and the gate is explicit:
		 * with no provider the vocabulary is empty anyway (the list's capabilities
		 * read is off too), and `skillReadProvided` keeps the read off the inert
		 * fallback client as well, so nothing can fetch on a document that mounts
		 * no cache. Fail-closed: an unexpandable `$name` is sent as prose, which is
		 * what a host with no cache could ever have rendered.
		 */
		const { client: skillReadClient, provided: skillReadProvided } =
			useOptionalQueryClient();

		const onSubmit = useMemo(
			() =>
				async (
					message: string,
					onEchoPainted?: () => void,
					opts?: {
						dictatedAway?: true;
						inputMode?: "dictated" | "mixed";
						delivery?: ComposerDeliveryMode | null;
					},
				) => {
					/*
					 * A BUBBLE THAT CANNOT RUN IS NEVER POSTED (UX round 1, U1).
					 *
					 * §K answers `baseline-U2` in one sentence: "with no model resolved the send
					 * control IS `Choose a model` … Enter does the same; a bubble that cannot run
					 * is never posted." The chip half shipped; the Enter half did not. Measured on
					 * the live app: with the draft's model unresolved, Enter posted a user bubble
					 * into the transcript that no runtime could answer, stamped in the transcript a
					 * turn that never ran - the exact state `baseline-U2` is about.
					 *
					 * GATED HERE, ON `onSubmit`, because this is the ONE function both doors reach:
					 * the form's `type="submit"` control and the Enter key both end in
					 * `useMessageInput`'s submit, which calls this. A second gate on the key alone
					 * is how the button and the key start disagreeing - the defect round 1 found in
					 * the refusal, one door over.
					 *
					 * WHAT HAPPENS INSTEAD. The affordance is the pane's own `Choose a model`
					 * (it is rendered by the strip, above the box, in exactly this state), and when
					 * the backend can honour a pick the same affordance is one key away, so the key
					 * opens it rather than doing nothing. With no picker to open (a backend that
					 * advertises no `draft_selection`) the press is a no-op and the chip is the
					 * only route, which is what §K says the screen offers.
					 */
					if (draftModelUnresolved) {
						sessionStatus?.onOpenDraftPicker?.("session.model");
						/*
						 * And the same `false`: this gate refuses the press too - it hands it to the
						 * picker instead - so the box must keep its text. It was a bare `return`
						 * (QA Q4's finding, one gate over), which retired a draft the user still
						 * had to send once they had chosen a model.
						 */
						return false;
					}
					/*
					 * A LIVE TAKE OWNS THE KEY (UX review round 1, U2).
					 *
					 * While a recording is up, Enter's job is to CONFIRM THE TAKE - the
					 * recording branch below is that door, and the footer says so
					 * ("Recording. Press the stop button when you're done."). It was not
					 * the only door: the window-level recording listener runs after
					 * React's delegated textarea handler, so the submit had already been
					 * decided by the time the take's own Enter arrived, and the press
					 * posted the TYPED draft while the take's words were never written
					 * (measured live, 3/3: the daemon's history carried the typed text,
					 * `input_mode: typed`, and no transcript). The dictating user's most
					 * likely press sent a different message than the one they were
					 * composing.
					 *
					 * Refused HERE, beside the model gate and for its reason: this is the
					 * one function both doors (the form's submit control and the Enter
					 * key) reach, so a second gate on the key alone is how the two start
					 * disagreeing. `isTranscribing` is included because a transcript is
					 * still landing - a send then would race the take's own write for the
					 * same box.
					 */
					/*
					 * `return false`, NOT a bare `return` (UX round 2 / QA Q4). `useMessageInput`
					 * reads only `outcome === false` as a refusal (`use-message-input.ts`) and
					 * treats `undefined` as an ACCEPTED send: it cleared the box, retired the
					 * draft and logged the payload with no request ever made - the take's words
					 * lost and the typed draft gone with them, silently (measured live, 3/3).
					 * This is the shape the Esc-cancel path already refuses in, so the press now
					 * leaves the text exactly where the user left it.
					 */
					/*
					 * THE LIVE-TAKE GATE IS THE PRESS'S OWN, AND A DICTATED-AWAY DELIVERY IS NOT
					 * A PRESS (bug 2). While a transcript is in flight this refuses the key
					 * because a send would race the take's own write for the box. The away
					 * delivery runs INSIDE that state by construction - it IS the take - and
					 * its box is another composer's or nobody's, so the race it guards against
					 * cannot arise. Skipped only for `opts.dictatedAway`; every other send keeps
					 * the gate exactly as it was.
					 */
					if (!opts?.dictatedAway && (isRecording || isTranscribing))
						return false;
					// Assembled by the same function the composer compares against, so the
					// string sent, stored, guarded and reasoned about by the copy is one
					// string on the reply path too. Building the prefix inline here put it
					// downstream of every comparison and deadlocked Restore - see
					// `buildSendPayload`.
					/*
					 * A DRAFT PANE IS THE ONE PLACE THE STORE CANNOT RUN YET, and the most
					 * likely first use of this feature is exactly that pane (UX round 1, U2).
					 * `credentialSessionId` is undefined until a session exists, the session is
					 * created INSIDE the send, and the whole point of §9 is that the value is
					 * in the session's tool environment BEFORE the message citing it leaves.
					 * So when there is no session to reach, the store defers to the host's own
					 * `beforeAdmission` seam - the one window between `sessions.create`
					 * answering and `sessions.message` going out - and the payload it sends is
					 * the UNSUBSTITUTED text, so the seam still gets to write the citation
					 * after it has stored. `settled` carries the answer back out of the seam
					 * for the toasts, which cannot be raised before the send on this path
					 * because there is nothing to raise them about until it lands.
					 */
					let settled:
						| {
								text: string;
								stored: string[];
								refused: string[];
								unconfirmed: string[];
						  }
						| undefined;
					// Assembled by the same function the composer compares against, so the
					// string sent, stored, guarded and reasoned about by the copy is one
					// string on the reply path too. Building the prefix inline here put it
					// downstream of every comparison and deadlocked Restore - see
					// `buildSendPayload`.
					/*
					 * THE COMPLEMENT OF THE SEAM'S CONDITION — and the polarity is the
					 * whole point: `seam` exists on exactly the panes this ternary does
					 * NOT store on yet. A draft has no session to store against, so it
					 * keeps the literal and the store's own admission hook settles it
					 * through the seam above; an attached pane stores HERE, in the send,
					 * before the payload is built. Swapping the arms silently detaches
					 * the citation store from every attached send and double-settles the
					 * draft (round-2 review, R2-1 — it shipped swapped once).
					 */
					const carried = credentialSessionId
						? await storeCitedCredentials(message)
						: { text: message, stored: [], refused: [], unconfirmed: [] };
					if (carried.stored.length > 0)
						showSuccessToast(storedNotice(carried.stored));
					/*
					 * THE OPERATOR HEARS IT TOO, on every refusal and not only the
					 * all-failed one. Warning rather than info: it reports a gesture that
					 * did not do what it looked like it did, and it names the retry that
					 * actually works — arming `/credential` and pasting again, because
					 * `/credential <KEY>` cannot reach any store (the space after the token
					 * opens a masked capture and the KEY is minted as a short secret).
					 */
					if (carried.refused.length > 0)
						showWarningToast(unstoredNotice(carried.refused));
					/*
					 * AND THE THIRD RECEIPT, which is not a failure and must not be worded as
					 * one: the store never confirmed the write, so the operator is told what
					 * was observed ("could not be confirmed") rather than what was not
					 * ("could not be stored"), and the notice names the one check that settles
					 * it. Raised on the same warning surface for the same reason as the refusal
					 * above: a gesture that did not do what it looked like it did.
					 */
					if (carried.unconfirmed.length > 0)
						showWarningToast(unconfirmedNotice(carried.unconfirmed));
					/*
					 * THE `$skill` EXPANSION (issue #664), INLINE AND MULTI now — every
					 * boundary `$name` matching a DISCOVERED name fires, not only a leading
					 * one, and a message may name several. `planSkillMentions` is the
					 * harness's own trigger (`local_operator/sigils.py::skill_mentions`),
					 * so the token the ink painted is the token that expands; the
					 * vocabulary is the `skills.list` answer with no hard-coded names.
					 *
					 * THE PAYLOAD IS THE USER'S TEXT VERBATIM and one tail block carrying
					 * a body per fired name, joined by a blank line (`renderSkillBlock`,
					 * byte-identical to `invoke.py`). `harness.rows.user_row_text` strips
					 * that block back off, and this side's `displayTextOf` does the same,
					 * which is what keeps the row on screen the typed line rather than a
					 * wall of SKILL.md.
					 *
					 * A skill whose body cannot be read is NOT silently swallowed: one
					 * keyed notice per skipped name — empty body, or the read failed — the
					 * rest still attach, and when NONE attach the text goes through
					 * untouched. That is the harness's own trade: a message the user can
					 * see and resend beats a gesture that looked like it fired and did not.
					 */
					const skillNames = skillNamesRef.current;
					const messageQuoteSpans = findQuoteSpans(message, replies);
					const planned = planSkillMentions(
						maskQuoteMarkers(message, messageQuoteSpans),
						skillNames,
					);
					/*
					 * THE SESSIONLESS BODY READ (#690's draft-pane finding, closed): the read
					 * travels with the composer's OWN folder — the staged cwd on a first
					 * message, the session's cwd once attached — so a `$skill` expands on a
					 * first message exactly as it does in a live one. The plan reads the
					 * TYPED line before anything splices it, and the vocabulary it resolves
					 * against is the same sessionless answer the list shows.
					 *
					 * ONE READ PER NAME, AND ITS RESULT HANDED TO WHICHEVER PATH COMPOSES
					 * (`readPlannedSkillBodies`): a second read inside the seam would be a
					 * second request for an answer already in hand.
					 */
					// A paid draft has one byte-bound first prompt. Reject expansions
					// rather than silently dropping a credential, skill or quote.
					if (
						paidDraft &&
						(planned.length ||
							replies.length ||
							attachments.length ||
							unbackedMarkers(message, []).length ||
							!cloudPrepareText.safeParse(message).success)
					) {
						onSlashNote?.(t("ui.chat.cloud_prepare.text"));
						return false;
					}
					const readPlanned = () =>
						readPlannedSkillBodies(planned, (name) =>
							readSkillBody(skillReadClient, cwd ?? "", name),
						);
					const raiseSkippedNotes = (
						skipped: readonly {
							name: string;
							reason: "empty" | "unreadable";
						}[],
					) => {
						for (const { name, reason } of skipped)
							onSlashNote?.(
								t(
									reason === "empty"
										? "ui.chat.composer_notes.skill_empty_body"
										: "ui.chat.composer_notes.skill_load_failed",
									{ name },
								),
							);
					};
					/*
					 * THE BODY READ LEAVES THE PRESS'S PATH WHEN THE HOST CAN TAKE IT LATER
					 * (operator report, 2026-11-17: "I press enter and it's ... up to a second
					 * when there are skills noted in the message too. this shouldn't be the
					 * case, it should be instant or at least appear instant and run in the
					 * background if needed").
					 *
					 * EVERYTHING ABOVE THIS LINE IS THE PRESS'S OWN WORK — the credential
					 * rewrite, the plan, the composition — and it is a promise about the
					 * STRING, not a request. The bodies are a request: one desktop IPC and one
					 * daemon catalogue scan per name (measured p50 67 ms, max 80 ms, n=15, with
					 * no cache in the daemon), serial, all of it BETWEEN Enter and
					 * `onSendMessage` — so the bubble and the box waited on the wire. A host
					 * that honours `beforeAdmission` gives the press a window after the row is
					 * painted and before the message is admitted, and the read belongs there:
					 * started HERE so it overlaps the paint, awaited by the seam.
					 *
					 * THE SEAM IS THE ONLY CHANNEL THAT CAN CARRY IT. `onSendMessage`'s first
					 * argument is what a host that ignores the seam would post, so it stays
					 * the TYPED line here; a host that cannot honour the seam (the three
					 * quick-send rows, a story, a rig) keeps the awaited read and the composed
					 * first argument, which is the behaviour every one of them has today.
					 */
					const seamCarriesSkillRead =
						planned.length > 0 && skillReadProvided && admissionSeamHonoured;
					const seamSkillRead = seamCarriesSkillRead ? readPlanned() : null;
					let skillBlock = "";
					if (
						planned.length > 0 &&
						skillReadProvided &&
						!seamCarriesSkillRead
					) {
						const read = await readPlanned();
						raiseSkippedNotes(read.skipped);
						skillBlock =
							read.entries.length > 0 ? renderSkillBlock(read.entries) : "";
					}
					/*
					 * THE ONE COMPOSITION, over whichever text the credential step settled
					 * on — and WHY IT IS ONE (QA round 1, Q-1, the blocker). On a DRAFT pane
					 * the credential work runs inside the store's `beforeAdmission` seam, and
					 * the store lets that seam's RETURN REPLACE the payload the press built
					 * (`admitChatDraft`: `(await beforeAdmission(id)) ?? text`). The seam used
					 * to answer with the substituted raw line, so a first-message `$skill`
					 * degraded to prose: the read succeeded, the payload was built, and the
					 * replacement discarded it — the exact string the model then received
					 * was the typed line. Both paths therefore end HERE: the attached path
					 * composes once over `carried.text`, the seam composes over the
					 * substituted text it just settled. One builder, so the two cannot
					 * drift — the failure was invisible precisely because every gate, the
					 * read and the list were all working; only the final string was
					 * replaced.
					 *
					 * AND THE BLOCK IS A PARAMETER (bug 1): the seam composes from the bodies
					 * it awaited, so the builder cannot close over a block the press did not
					 * read.
					 */
					const composeOutgoing = (
						substitutedText: string,
						block: string,
					): string =>
						buildSendPayload(
							block ? `${substitutedText}\n\n${block}` : substitutedText,
							replies,
						);
					/*
					 * THE SEAM EXISTS WHENEVER SOMETHING IS STILL TO SETTLE AFTER THE PRESS:
					 * a credential that has no session to be stored into yet (a draft pane),
					 * or a `$skill` read the press started and did not await. An attached
					 * pane with neither keeps `undefined` — the pre-seam behaviour, byte for
					 * byte.
					 */
					const seam =
						!credentialSessionId || seamCarriesSkillRead
							? async (sessionId: string) => {
									/*
									 * THE CREDENTIAL STEP, AND ONLY ON THE PANE THAT COULD NOT TAKE IT
									 * AT THE PRESS: an attached pane settled `carried` above, and
									 * storing it a second time inside the seam would repeat a write
									 * whose answer the press already reported.
									 */
									if (!credentialSessionId)
										settled = await storeCitedCredentials(message, sessionId);
									const substituted = settled?.text ?? carried.text;
									if (!seamSkillRead)
										return composeOutgoing(substituted, skillBlock);
									/*
									 * THE BODIES, READ WHILE THE PRESS WAS PAINTING. A read that could
									 * not answer is `readSkillBody`'s own `null`, reported per name and
									 * sent WITHOUT the block (the design agreed with UX to keep today's
									 * semantics: the note says what happened, the message goes as
									 * written). The `catch` is the belt on that brace — a throw here
									 * would fail the whole send, and a message the user can see and
									 * resend beats a gesture that looked like it fired and did not.
									 */
									try {
										const read = await seamSkillRead;
										raiseSkippedNotes(read.skipped);
										return composeOutgoing(
											substituted,
											read.entries.length > 0
												? renderSkillBlock(read.entries)
												: "",
										);
									} catch {
										return composeOutgoing(substituted, "");
									}
								}
							: undefined;
					const outgoingText = composeOutgoing(carried.text, skillBlock);
					const accepted = await onSendMessage(
						/*
						 * THE COMPOSED PAYLOAD WHEN THE PRESS HAD TO READ THE BODIES ITSELF (a host
						 * that ignores the seam, or one with no `$skill` in the message), and the
						 * TYPED line when the seam carries them: `seamSkillRead` is the one fact
						 * that decides, and `outgoingText` above is built from that same read, so
						 * the two cannot disagree. With the seam the payload travels with its
						 * markers as before — the bodies were read from the TYPED line, and the
						 * prose is whichever text the credential step settled on.
						 */
						paidDraft ? message : outgoingText,
						attachments.map((a) => a.path),
						onEchoPainted,
						// The typed text, beside the composed payload: the gate answer path
						// resolves an option ordinal against THIS, never against the string
						// the reply prefix or inline quote markers produced.
						stripQuoteMarkers(message, replies).trim(),
						paidDraft ? undefined : seam,
						/*
						 * HOW THIS MESSAGE WAS PRODUCED, stamped at the press (arch §4.2):
						 * `typed`, `dictated`, or `mixed`. Carriage only - nothing in this
						 * app renders it, and the store pins it so a retry replays the same
						 * bytes. `undefined` when the backend has not advertised
						 * `features.input_mode`; the page's `send` applies that gate.
						 *
						 * A dictated-away delivery carries the value FROZEN when its words
						 * landed: this closure is a composer that may already be gone, and
						 * its own flags describe the box it had, not the one it wrote to.
						 */
						opts?.inputMode ?? inputModeForSend(),
						/*
						 * THE SEVENTH ARGUMENT: this send is bound to the conversation it
						 * started in rather than to the pane on screen (bug 2). Only the
						 * dictated-away path passes it; every other door leaves it
						 * `undefined`, which is what keeps the page's view gate, its
						 * validation hold and its navigation exactly as they were.
						 */
						opts?.dictatedAway ? { originBound: true } : undefined,
						/*
						 * THE EIGHTH ARGUMENT: WHICH DELIVERY MODE THE PRESS SELECTED (see
						 * `sendKeyOf`): the chord mode when the press was a bound chord, `null`
						 * for plain Enter. Threaded from the hook's options so the page can
						 * resolve it against the settings default; every non-key door above
						 * arrives with `opts` undefined and reports plain Enter.
						 */
						opts?.delivery ?? null,
					);
					if (accepted !== false) {
						if (conversationId && replies.length > 0) {
							rememberQuoteGraveyard(conversationId, replies);
						}
						/*
						 * THE PROVENANCE DIES WITH THE MESSAGE IT DESCRIBED. The reset
						 * effect below would catch the empty box anyway, but only AFTER an
						 * in-flight send settles - and a transcript landing inside that
						 * window would otherwise inherit this message's flags (a dictated
						 * follow-up reported `mixed`).
						 */
						sawTypingRef.current = false;
						sawDictationRef.current = false;
					}
					// The deferred store's own receipts, raised now that they exist.
					if (accepted !== false && settled) {
						if (settled.stored.length > 0)
							showSuccessToast(storedNotice(settled.stored));
						if (settled.refused.length > 0)
							showWarningToast(unstoredNotice(settled.refused));
						if (settled.unconfirmed.length > 0)
							showWarningToast(unconfirmedNotice(settled.unconfirmed));
					}
					/*
					 * A failure leaves the composer's payload alone, replies and attachments
					 * included, because the STORE put it back and this component must not
					 * undo that: the chips it would restore are already restored, the text is
					 * on its way in through `pendingText`, and the retry is one press of Send
					 * (or of the notice's Retry) over unchanged bytes.
					 */
					if (accepted === false) return accepted;
					/*
					 * THE CHIP ROW IS NOT CLEARED HERE ANY MORE, and that is the fix rather
					 * than an omission. It used to be cleared on this line - i.e. once the
					 * send had settled - while the text left the box at the echo, so the
					 * whole in-flight window showed the transcript's copy of the message
					 * with its attachment beside the composer's chip for the same file. The
					 * two halves now leave together, in `use-message-input`'s `clearOnce`,
					 * which is the one trigger both of them share (`clearStagedPayload`).
					 * AN OFF-RECORD ASK'S PAYLOAD IS THE ASK'S TO SETTLE (review round 2, F6).
					 * The question left at the press, so nothing here can know yet whether it
					 * will be answered — and the two outcomes retire different things: an
					 * ANSWERED ask consumed the staged reply and the credential it carried, so
					 * both go as an accepted send's do; a REFUSED one keeps them, which is the
					 * pre-F1 behaviour of that branch and the rule the block above states for a
					 * refusal ("the operator's unsent draft must not lose the value behind a
					 * pill they can still see"). Retiring on the press retired them either
					 * way, and said nothing about it.
					 *
					 * The refusal itself is NOT repeated here: it belongs to the surface that
					 * owns the exchange — the panel, or the composer's own error line when the
					 * panel is gone (`chat-page.tsx`) — and a second copy of another surface's
					 * sentence is a second place for the two to drift apart.
					 */
					if (isOffRecordAsk(accepted)) {
						settleOffRecordPayload(accepted, retireAcceptedPayload);
						return accepted;
					}
					retireAcceptedPayload();
					return accepted;
				},
			[
				paidDraft,
				onSendMessage,
				conversationId,
				attachments,
				replies,
				/*
				 * The retirement is reached through `retireAcceptedPayload` and no longer
				 * through this closure's own body, so the values it needs are ITS
				 * dependencies rather than this memo's - listing them here too is the
				 * stale-closure hazard in reverse (this memo would be rebuilt for a value
				 * nothing in it reads).
				 */
				retireAcceptedPayload,
				storeCitedCredentials,
				// The seam's own decision reads it: with a session there is nothing to
				// defer, so only a new-chat pane hands the host a callback.
				credentialSessionId,
				// The send gate above, and the affordance it hands the press to
				// (UX round 1, U1): a memo that read neither would keep sending after a
				// pick resolved, or refuse after one arrived.
				draftModelUnresolved,
				sessionStatus?.onOpenDraftPicker,
				// The stamp read at the press (see `inputModeForSend`); a memo that
				// did not read it would keep sending the value captured at mount.
				inputModeForSend,
				// The live-take gate above (UX round 1, U2): a memo that captured
				// these at mount would keep posting the typed draft while a take is
				// up, which is the defect the gate exists for.
				isRecording,
				isTranscribing,
				// The `$skill` expansion (issue #664): the cache a body is read
				// through, the folder the read addresses (the sessionless seam
				// reads `cwd`, not a session), and the note surface for a skill
				// that cannot be loaded. The VOCABULARY itself rides
				// `skillNamesRef` (see its declaration) because the send memo is
				// built before the hook that fetches it.
				skillReadClient,
				skillReadProvided,
				cwd,
				onSlashNote,
				// Whether this host can take the `$skill` read through the seam (bug 1):
				// a memo that captured the old value would keep awaiting the bodies on a
				// host that had become able to take them later, or send it a typed line
				// it cannot compose.
				admissionSeamHonoured,
			],
		);

		/*
		 * IS A SEND FOR THIS CONVERSATION STILL GOING OUT?
		 *
		 * The window the operator reported as having nothing to say: the box has been
		 * emptied by the echo, the transcript already shows the message, and the
		 * field's slot showed the invitation to start something else while this one
		 * was still on its way.
		 *
		 * READ FROM THE STORE'S ROW rather than from a prop or from this composer's
		 * own state, which is what review round 2's R2-1 established the hard way.
		 * `sendInFlight` (below) is a `useState` of THIS component, and `chat-page`'s
		 * `admitting` - what round 1 wired this from - is a `useState` of the panel the
		 * New-chat identity flip REPLACES (`panelIdentityFor`, "THE FLIP IS A
		 * REMOUNT"), so on the arm the operator photographed both were false and the
		 * box fell through to `Waiting for the agent`. A row is not state of the keyed
		 * subtree: `sendUnsettledForSession` finds it by the CONVERSATION's identity -
		 * the session id, a `send:<id>` key, or the draft key while the create is in
		 * flight - and it describes the same send the pane's `starting` latch does
		 * (there from the painted row, `pendingSendForView`; here from the claim's own
		 * `pending`), so the box and the transcript's line cannot disagree about
		 * whether a send is going out. A different conversation is a different row,
		 * which is the boundary that keeps its send from reaching this composer.
		 *
		 * OR'd with `sendInFlight` at the placeholder call: the hook's flag covers the
		 * press this composer made before that row exists at all (and on the arms - a
		 * slash command, a gate answer, a legacy send - where it never will), and the
		 * row covers the panel that replaces this one.
		 */
		const sendUnsettled = useCanonicalSessionsStore((state) =>
			sendUnsettledForSession(state.drafts, conversationId),
		);
		const sendAdmitted = useCanonicalSessionsStore((state) =>
			sendAdmittedForSession(state.drafts, conversationId),
		);
		const {
			inputValue: newMessage,
			setInputValue: setNewMessage,
			handleKeyDown,
			handleSubmit: submitMessage,
			textareaRef,
			sendInFlight,
			appendTranscriptText,
			transcriptTail,
		} = useMessageInput({
			conversationId,
			onSubmit,
			scrollToBottom,
			// §6: no persisted draft write while a masked capture is open.
			draftHeld: isTyping(capture),
			// U1: a host with no transcript retires its own box on an accepted send.
			transcriptless,
			/*
			 * §5/§6's disclosure travels WITH the draft it describes, on every write
			 * this hook makes — including the keystrokes that follow the cancel, which
			 * is why it rides the hook rather than being written by the composer's own
			 * capture path alone. Design round 2's D2 was the missing half of §6's
			 * then-deliberate decision to persist the Esc-restored characters (retired
			 * 2026-10-22; Esc no longer restores any): the characters came back and the
			 * sentence that makes them legible did not.
			 *
			 * A FUNCTION OF THE VALUE rather than a number, because the write happens
			 * inside the keystroke's own handler: a number captured at render time still
			 * describes the text BEFORE that keystroke, which is exactly how the stale
			 * count reached the draft with text it did not describe (UX round 3, U12).
			 * The hook asks with the value it is about to write, and the one answer for
			 * "does this text disclose anything" is `disclosureOver`.
			 */
			draftUnredacted: disclosureOver,
		});

		/*
		 * A send this composer made is unacknowledged: the one fact slot B's role
		 * function and the Send-recording hold read (`composer-slots.ts`).
		 */
		const sendBusy = sendInFlight || sendUnsettled;

		/*
		 * The reset: when the box is EMPTY and no send of this composer is still
		 * unsettled - the moment the box's content has nothing left to attribute.
		 * `sendInFlight`/`sendUnsettled` are the exclusion that keeps a send's own
		 * clear from stealing a provenance the refusal arm is about to hand back
		 * with the text (see the flags' own note above).
		 */
		useEffect(() => {
			if (newMessage === "" && !sendInFlight && !sendUnsettled) {
				sawTypingRef.current = false;
				sawDictationRef.current = false;
			}
		}, [newMessage, sendInFlight, sendUnsettled]);

		/*
		 * What the sentence is about, AS OF THIS RENDER: the count when the box still
		 * holds the text the Esc produced, and `null` otherwise.
		 *
		 * THE RENDERED HALF of `unredactedOverBuffer`, the same rule `disclosureOver`
		 * wraps for the persisted half — one answer, asked with two buffers, instead of
		 * two predicates that have to be kept in step. What it buys is that the notice
		 * comes DOWN on the first edit (UX round 3, U12): the count and the buffer it
		 * was taken over are compared HERE, so the sentence cannot be rendered over
		 * text it does not describe, in the same commit as the edit that changed the
		 * text. The retirement effect further down clears the state itself (and so the
		 * store with it); this line is why the render cannot lag that effect by a
		 * commit, and the effect is why the state does not outlive the box.
		 */
		const unredactedChars = unredactedOverBuffer(disclosure, newMessage);

		// Slash completion reads the caret position, so it lives above the
		// textarea's own onChange rather than deriving position from the value.
		const [caret, setCaret] = useState(0);
		const [composing, setComposing] = useState(false);

		/*
		 * Inline quote state: `quoteSpans` locates every backed inline quote marker
		 * in `newMessage`, `maskedMessage` replaces those markers with same-length
		 * underscores for sigil parsers (`/`, `@`, `$`) without shifting offsets,
		 * and `unindexedReplies` isolates any legacy pre-inline replies that still
		 * render above the box via `<ReplyPreview>`.
		 */
		const unindexedReplies = useMemo(
			() => replies.filter((reply) => typeof reply.index !== "number"),
			[replies],
		);
		const quoteSpans = useMemo(
			() => findQuoteSpans(newMessage, replies),
			[newMessage, replies],
		);
		const maskedMessage = useMemo(
			() => maskQuoteMarkers(newMessage, quoteSpans),
			[newMessage, quoteSpans],
		);
		const quoteMirrorRef = useRef<HTMLDivElement | null>(null);
		const repliesRef = useRef(replies);
		repliesRef.current = replies;
		const lastSelectionRef = useRef<TrackedSelection>({
			touched: false,
			start: 0,
			end: 0,
		});
		const [fieldSelection, setFieldSelection] = useState<{
			start: number;
			end: number;
		}>({ start: 0, end: 0 });
		const [fieldFocused, setFieldFocused] = useState(false);
		const pendingSelectionRef = useRef<{
			start: number;
			end: number;
			direction?: SelectionDirection;
		} | null>(null);
		const [selectingInField, setSelectingInField] = useState(false);
		const selectingCleanupRef = useRef<(() => void) | null>(null);
		const draggingQuoteRef = useRef<QuoteSpan | null>(null);
		const pendingQuoteDropRef = useRef<{
			fromSpan: QuoteSpan;
			prevBuffer: string;
			prevReplies: Reply[];
		} | null>(null);
		const pendingCrossDropReplyRef = useRef<Reply | null>(null);
		type QuoteUndoEntry = {
			before: string;
			after: string;
			beforeReplies: Reply[];
			afterReplies: Reply[];
			beforeCaret: number;
			afterCaret: number;
		};
		const quoteUndoStackRef = useRef<QuoteUndoEntry[]>([]);
		const quoteRedoStackRef = useRef<QuoteUndoEntry[]>([]);
		const pushQuoteUndo = useCallback((entry: QuoteUndoEntry) => {
			const stack = quoteUndoStackRef.current;
			stack.push(entry);
			if (stack.length > 32) stack.shift();
			quoteRedoStackRef.current = [];
		}, []);
		const lastConversationIdRef = useRef<string | undefined>(conversationId);
		useLayoutEffect(() => {
			if (lastConversationIdRef.current !== conversationId) {
				lastConversationIdRef.current = conversationId;
				lastSelectionRef.current = { touched: false, start: 0, end: 0 };
				setFieldSelection({ start: 0, end: 0 });
				quoteUndoStackRef.current = [];
				quoteRedoStackRef.current = [];
				draggingQuoteRef.current = null;
				pendingQuoteDropRef.current = null;
				pendingCrossDropReplyRef.current = null;
			}
		}, [conversationId]);
		useEffect(() => {
			if (newMessage === "") {
				lastSelectionRef.current = { touched: false, start: 0, end: 0 };
				setFieldSelection({ start: 0, end: 0 });
			}
		}, [newMessage]);
		useEffect(
			() => () => {
				selectingCleanupRef.current?.();
				selectingCleanupRef.current = null;
			},
			[],
		);
		/*
		 * Additive-only graveyard resurrection for same-session history recall
		 * (`ArrowUp`/`ArrowDown`) and native undo after Cut: never prunes replies
		 * passively, keeps its own passive conversation ref (independent of the
		 * layout effect above), and verifies `newMessage` actually belongs to
		 * `conversationId`'s row so an outgoing conversation's buffer can never
		 * pollute an incoming conversation's reply list on a switch commit.
		 */
		const lastResurrectedConversationIdRef = useRef<string | undefined>(
			conversationId,
		);
		useEffect(() => {
			if (!conversationId) {
				lastResurrectedConversationIdRef.current = conversationId;
				return;
			}
			if (lastResurrectedConversationIdRef.current !== conversationId) {
				lastResurrectedConversationIdRef.current = conversationId;
				return;
			}
			const convRow =
				useConversationInputStore.getState().inputByConversation[
					conversationId
				];
			const expectedInput =
				convRow?.currentHistoryIndex !== null &&
				convRow?.currentHistoryIndex !== undefined
					? (convRow.submittedMessages?.[convRow.currentHistoryIndex] ?? "")
					: (convRow?.currentInput ?? "");
			if (newMessage !== expectedInput) return;
			const currentReplies = repliesRef.current;
			const resurrected = resurrectQuotesFromGraveyard(
				conversationId,
				newMessage,
				currentReplies,
			);
			if (resurrected !== currentReplies) {
				syncInlineReplies(conversationId, resurrected);
			}
		}, [conversationId, newMessage, syncInlineReplies]);

		const reconcileQuoteReplies = useCallback(
			(nextBuffer: string, baseReplies: readonly Reply[]): Reply[] => {
				if (!conversationId) return [...baseReplies];
				if (baseReplies.length > 0) {
					rememberQuoteGraveyard(conversationId, baseReplies);
				}
				const withResurrected = resurrectQuotesFromGraveyard(
					conversationId,
					nextBuffer,
					baseReplies,
				);
				const pruned = pruneOrphanedInlineReplies(nextBuffer, withResurrected);
				if (pruned !== baseReplies) {
					syncInlineReplies(conversationId, pruned);
				}
				return pruned;
			},
			[conversationId, syncInlineReplies],
		);
		/*
		 * The live session this composer addresses, or undefined for a draft — the
		 * key the argument list's ENTITY source may query with.
		 *
		 * `sessionStatus` is the WRONG question, and the report of issue #780 is
		 * what it cost: a draft pane supplies it too (the page builds it from the
		 * `sessions.preview` answer), so keying on its presence handed the entity
		 * lists the pane's synthetic `draft:<uuid>` — a key the `commands.entities`
		 * op schema refuses before the wire, which the popup renders as "The list
		 * could not be loaded. Try again." What distinguishes a live pane is that
		 * its `conversationId` IS the canonical id (the page opens the stream on
		 * the identity it passes down) and a draft pane's is the pane's own key.
		 *
		 * So the gate is the wire's own session-id pattern, applied once in
		 * `entitySessionId` — the same coercion `mcpTransportSession` gave the
		 * `/mcp` read for this exact class (PR #726). Anything the pattern refuses
		 * leaves this undefined, which is the honest "needs an open conversation"
		 * state rather than a query against a draft key that could only fail.
		 */
		const slashSessionId = entitySessionId(conversationId);
		/*
		 * The pane's own answer, and the one the two arming sentences read: a draft
		 * pane supplies `sessionStatus` (from the preview) and holds a non-empty
		 * `conversationId` (the pane's identity), so "is this composer holding a
		 * session id" is TRUE on the very pane whose next Enter the dispatcher
		 * refuses (UX U1). The popup's line and the note are the surfaces on screen
		 * before and after that Enter, so both take the caller's answer.
		 */
		const paneHasSession = propPaneHasSession ?? false;
		const activeTeam = sessionStatus?.frontend?.active_team;
		const activeAgent = sessionStatus?.frontend?.active_agent;
		const activeProfile = useMemo(
			() => ({
				team: activeTeam,
				agent: activeAgent,
			}),
			[activeTeam, activeAgent],
		);
		const slash = useSlashCompletion({
			inputValue: maskedMessage,
			selectionStart: caret,
			sessionId: slashSessionId,
			paneHasSession,
			activeProfile,
			activeModel: activeModelForDefault(
				sessionStatus?.frontend?.effective_model ??
					sessionStatus?.frontend?.selected_model,
			),
			/*
			 * THE SPEC IN FORCE, whole rather than narrowed (`activeModel` above
			 * keeps only the two fields `/model default` writes) — the source of
			 * the `/fast` row's live slot. Same snapshot fields the model chip
			 * labels itself from once no switch is pending: the chip's own path
			 * also considers `pendingModel`, so during an unconfirmed switch the
			 * two describe different specs (each truthful); outside it they agree.
			 */
			activeSpec:
				sessionStatus?.frontend?.effective_model ??
				sessionStatus?.frontend?.selected_model,
			/*
			 * The pane's working directory, for the sessionless MCP catalog read the
			 * argument list makes — the document it answers depends on this and on
			 * the session (its query key is `(cwd, sessionId)`).
			 */
			cwd,
		});

		/*
		 * THE SPLASH YIELDS TO AN OPEN ARGUMENT PICKER (design round 1, D3).
		 *
		 * On an empty pane the roster opens above the composer INTO the splash:
		 * measured at 1280x720 (the design round's own rects), the roster's
		 * 178.7px box tops out at y357.9 while the greeting's `h2` ends at y367.2
		 * and the splash band ends at y458.7 — 9.3px of the heading plus the
		 * whole chips row sit under the list. A height cap that clears the band
		 * is not available: the popup's bottom edge is fixed at y536.6 by its
		 * `bottom-full` anchor, so clearing y458.7 would cap the box at 77.9px —
		 * less than its own label and footer — leaving zero roster rows. The band
		 * yields instead, the same motion the transcript makes on the first send:
		 * while the argument list is open nothing is painted under the popup, and
		 * the mark, greeting and chips return the moment it closes (Esc, a pick,
		 * or the list going away). Scoped to the ARGUMENT phase: the command
		 * phase's list is a pre-existing overlay this finding does not touch.
		 */
		const showSplash =
			showEmptyChatPrompt && !(slash.open && slash.phase === "argument");

		/*
		 * THE `$skill` LIST (issue #664), the third member of the popup family. Its
		 * vocabulary is the SESSIONLESS catalogue read, so it answers from the
		 * composer's OWN folder — the staged cwd on a draft, the session's cwd once
		 * attached — and a first message can invoke a skill before any session
		 * exists (that is #690's draft-pane finding, closed). It is off while a
		 * masked capture owns the box (its keys never reach a popup, and a `$`
		 * inside a secret must not paint a list over the mask), and where the
		 * answer cannot be had it states why rather than opening nothing
		 * (`skill-contract.ts` owns the states and their copy). The claim that
		 * suppresses it while a slash context is live at the caret is the hook's
		 * own (`skill-token.ts` documents why the desktop keeps that claim total).
		 *
		 * `attached` is the page's `paneHasSession` — the ONE predicate `/skills`
		 * is refused behind (`slash-dispatch.ts`) — because the empty notice may
		 * only carry the `/skills` pointer where the pointer can be followed.
		 */
		const skills = useSkillCompletion({
			text: maskedMessage,
			caret,
			cwd,
			attached: paneHasSession,
			commandNames: slash.commandNames,
			argumentWords: slash.argumentWords,
			enabled: !isTyping(capture),
		});
		/*
		 * The vocabulary the SUBMIT seam reads, refreshed whenever the answer changes:
		 * the send memo is created before this hook (see `skillNamesRef`), so this
		 * effect is what keeps the ref it reads current at the press.
		 */
		useEffect(() => {
			skillNamesRef.current = skills.vocabulary.map((row) => row.name);
		}, [skills.vocabulary]);

		/*
		 * THE `@` MENTION LAYER, beside the slash hook because the two are one popup
		 * mechanism over one field: both anchor to the same 4px strip, both route
		 * their keys in the handler below, and a reader looking at one without the
		 * other would not know which list a key is going to.
		 *
		 * TWO hooks and not one, because the two answers have different lifetimes. The
		 * PICKER's is about where the caret is and which directory that names; the
		 * RESOLUTION's is about every token in the whole draft, because the chip layer
		 * draws all of them and the atomic delete is asked about the one the caret is
		 * beside. They share the working directory and the value, which is all they
		 * have in common.
		 */
		const at = useAtPicker({
			text: maskedMessage,
			caret,
			cwd,
			enabled: mentionsEnabled,
			unsupported: mentionsUnsupported,
		});
		const atMentions = useAtResolution({
			text: maskedMessage,
			cwd,
			enabled: mentionsEnabled,
		});

		/*
		 * How many of the draft's references the agent will ask about before reading,
		 * which is the fact the outside-workspace fill states and a fill cannot
		 * announce.
		 *
		 * ONLY THE OUTSIDE HALF IS DESCRIBED, and the unresolved half deliberately is
		 * not: an unresolved token is the normal state of a half-typed path, so a
		 * sentence counting them would be re-announced on every keystroke of the one
		 * state that has to stay quiet, and it would be describing what the user is in
		 * the middle of writing. The sighted signal for that state is the ABSENCE of a
		 * fill, and the field's own text is the same evidence a screen reader reads.
		 */
		const outsideMentions = useMemo(
			() =>
				[...atMentions.resolved.values()].filter((fact) => fact.outside).length,
			[atMentions.resolved],
		);

		/*
		 * A caret a programmatic edit asked for, written to the DOM once the new
		 * value has rendered.
		 *
		 * `setCaret` alone only moves a shadow of the position: the textarea's own
		 * selection stays where the browser left it, so a completion made under an
		 * IME or by a click would leave the caret at the old cell and the next
		 * keystroke would land in the middle of the completed word.
		 */
		const pendingCaret = useRef<number | null>(null);

		/*
		 * THE MIRROR'S ELEMENT, held here because TWO components need it: the overlay
		 * paints the chip's ground through it, and the chip layer measures the marker
		 * runs' boxes off it (a textarea exposes no per-run geometry). One element, one
		 * ref, so the two layers cannot end up describing two different layouts.
		 */
		const mirrorRef = useRef<HTMLDivElement | null>(null);
		/*
		 * The last buffer React committed, so `applyCapture` can tell a write that
		 * MOVED the box from one that only re-affirmed it. Read by the caret rule
		 * below, which is the whole of the empty-span Escape fix.
		 */
		/*
		 * THE RESTORED DRAFT'S CARET IS SEEDED THROUGH THE MACHINERY ABOVE, not
		 * beside it: one write of the pair every other caret move in this file uses
		 * (`pendingCaret` plus `setCaret`), so the DOM selection and the state agree
		 * in this paint - the effect above does the DOM half as soon as the ref is set.
		 *
		 * WHY THE PAINT NEEDS IT (design round 1, D1): the tint is withheld where
		 * Enter would not run the draft, and that question is asked at the caret
		 * (`planForDraft(newMessage, caret)`). A draft the app restored from the store
		 * arrives with no keystroke, so without this the composer sits at position 0
		 * and reads a leading line as prose - the tint never paints - while the
		 * identical draft typed a character earlier runs as a command.
		 *
		 * RE-ARMED PER CONVERSATION, NOT PER MOUNT (code review round 5, MAJOR). The
		 * composer is rendered without a `key`, so switching conversations does NOT
		 * remount it - a once-per-mount flag left the incoming conversation's restored
		 * draft reading the OUTGOING one's caret, which feeds both the paint gate and
		 * the plan Enter reads. The id is the trigger, and it is the same identity the
		 * draft store is keyed by below; a pane with no conversation yet has nothing to
		 * restore, so `undefined` is left alone.
		 *
		 * The ref is still what makes it ONCE per conversation: the first non-empty
		 * value is the trigger rather than the mount, because `useMessageInput` seeds
		 * its value from the store in an effect - so the first render here is empty
		 * even when the store already holds a draft - and every later edit would
		 * otherwise drag a caret the user had moved to the end of the box.
		 */
		const caretSeededFor = useRef<string | null>(null);
		useLayoutEffect(() => {
			if (conversationId === undefined) return;
			if (caretSeededFor.current === conversationId) return;
			if (!newMessage) return;
			caretSeededFor.current = conversationId;
			if (lastSelectionRef.current.touched || pendingCaret.current !== null) {
				return;
			}
			pendingCaret.current = newMessage.length;
			setCaret(newMessage.length);
		}, [newMessage, conversationId]);

		const bufferNow = useRef(newMessage);
		// biome-ignore lint/correctness/useExhaustiveDependencies: the value is the trigger, the ref is what is written
		useLayoutEffect(() => {
			bufferNow.current = newMessage;
			const field = textareaRef.current;
			const sel = pendingSelectionRef.current;
			if (field && sel !== null) {
				pendingSelectionRef.current = null;
				pendingCaret.current = null;
				field.setSelectionRange(sel.start, sel.end, sel.direction ?? "none");
				return;
			}
			const at = pendingCaret.current;
			if (!field || at === null) return;
			pendingCaret.current = null;
			field.setSelectionRange(at, at);
		}, [newMessage, textareaRef, setDisclosure]);

		/*
		 * ---------------------------------------------------------------------
		 * The capture's own routing: keys, the mirrored change path, and paste
		 * ---------------------------------------------------------------------
		 *
		 * THE ORDER IS THE TUI'S (`editor.py:2890`): a live capture is asked FIRST,
		 * ahead of the slash handler and ahead of the ordinary submit, because while
		 * the mask is up the only safe default is that no other handler sees the key
		 * at all. Enter mints rather than sends, Esc cancels rather than dismisses,
		 * and every printable character is absorbed. The keys it does not claim fall
		 * through untouched — the arrows, the modifiers, anything that is not a
		 * printable character — so caret movement keeps its ordinary meaning.
		 */
		/** What the mint consults: the session's names UNION this composer's keys. */
		const takenCredentialNames = useCallback(
			() => [
				...sessionNamesRef.current,
				...[...payloadsRef.current.values()].map((payload) => payload.key),
			],
			[],
		);

		/**
		 * §6's other half: the MARKER text reaches the persisted draft.
		 *
		 * The rule §6 states is that the marker text IS persisted — it holds no
		 * secret — while the draft is not written WHILE the masked capture is open.
		 * Only the first half was implemented: the write was gated on
		 * `draftHeld: isTyping(capture)` as derived at RENDER time, and the mint
		 * writes the new buffer through the same setter in the same tick, while the
		 * mask is still open. So the post-mint value was skipped and no later write
		 * followed: `localStorage` kept the PRE-capture `/credential `, and a remount
		 * restored a token with no pill — contradicting §6 and losing the operator's
		 * citation (QA round 1, Q1).
		 *
		 * Called from the capture's OWN writes, which is where that half of the rule
		 * belongs: `handleChange` cannot see them, because the capture's edits never
		 * went through the textarea. A masked state writes nothing — the whole point
		 * of `draftHeld` — and every state the capture ENDS in does, which is what
		 * makes the persisted draft agree with the box at the moments the box changes
		 * for a reason the operator did not type.
		 *
		 * NO TYPED CHARACTERS ARE PERSISTED BY ANY ESC (2026-10-22). Until then the
		 * Esc-restored plaintext was persisted here on purpose (UX round 1, U4), which
		 * is how a cancelled credential reached `localStorage`. Esc now holds and then
		 * discards (§5), so what an Esc leaves for this write is the inert token and
		 * the operator's own prose around it.
		 */
		const persistDraft = useCallback(
			(capture: Capture, buffer: string) => {
				if (!conversationId) return;
				if (isTyping(capture)) return;
				useConversationInputStore.getState().setCurrentInput(
					conversationId,
					buffer,
					// The capture's own writes go through the same one answer as the
					// keystroke path, so a cancel that restores nothing (or a mint, which
					// ends the disclosure) writes a draft that discloses nothing.
					disclosureOver(buffer),
				);
			},
			[conversationId, disclosureOver],
		);

		/**
		 * Write one settled credential state into the composer.
		 *
		 * The value map and the buffer are written together and never apart: a
		 * buffer updated without its map is a pill whose secret is gone, and a map
		 * updated without its buffer is a secret nothing cites.
		 */
		const applyCapture = useCallback(
			(next: {
				capture: Capture;
				buffer: string;
				caret: number;
				payload?: CredentialPayload | null;
			}) => {
				const payload = next.payload ?? null;
				if (payload) {
					payloadsRef.current.set(payload.index, payload);
					nextIndexRef.current = Math.max(
						nextIndexRef.current,
						payload.index + 1,
					);
				}
				/*
				 * THE CARET IS ONLY MOVED WHEN THE BUFFER MOVED WITH IT (design §5; UX
				 * round 1, U1). The two are one write in every state but one, and that
				 * one is the EMPTY-SPAN ESCAPE: with nothing masked there is nothing to
				 * restore, so `cancelTypedCredential` answers the buffer it was given —
				 * React bails out of the identical `setNewMessage`, the effect above
				 * never runs, and the position parked here was therefore never consumed.
				 * It stayed armed for the operator's NEXT character, which landed at the
				 * old offset with the caret snapped back one behind it — measured as
				 * "/credential ", Esc, "hello there" -> "/credential ello thereh", every
				 * character inserted before the previous one. The reference closes this
				 * by suspending the cancel's own edit from the sync
				 * (`_cancel_credential_typing`'s `_suspend_credential_sync`,
				 * `editor.py:6452`); the port has no sync on that path at all, so the
				 * equivalent is to not post a caret the buffer never asked for.
				 */
				if (next.buffer !== bufferNow.current) {
					pendingCaret.current = next.caret;
					setCaret(next.caret);
				}
				/*
				 * The capture's own write, so the teardown effect below can tell it apart
				 * from a whole-buffer replacement somebody else made.
				 */
				captureOwnedBuffer.current = next.buffer;
				/*
				 * AN ARM DOES NOT RETIRE THE GESTURE RECORD, and this is the difference
				 * between the app and the harness (QA round 8, Q16). The arm is the
				 * token's OWN consequence — the pick writes the token and arms it, and a
				 * keystroke after a cancelled token re-syncs the same arm — so clearing
				 * the record here meant a real edit that MOVED the token arrived at the
				 * planner as a word nobody had touched: prose, sent, with the secret in
				 * it. `#238`'s property is the reason the record must survive instead: a
				 * token that reaches the dispatcher has its arguments REFUSED, so a
				 * secret can never land in command text.
				 *
				 * What still retires the record: a new Escape (a new cancel writes its
				 * own), a conversation switch, and a draft that no longer contains the
				 * run the gesture left — the last two below, because the record describes
				 * a token that is still in the box.
				 */
				/*
				 * UNPINNED, and stated so rather than left looking pinned (review rounds
				 * 11/12): this prune and the `lastIndex` reset above are both fixed-but-
				 * unpinned. Removing the prune leaves the suite green because the harness's
				 * edit path never produces the buffer state the app reaches (a masked
				 * citation, or the token with its trailing space consumed), and removing
				 * the reset leaves it green because the module's own readers reset the same
				 * shared regex first — the reset is defence in depth. The seam's own rule,
				 * below, IS pinned (round 12's tail case fails on the untrimmed seam).
				 *
				 * The record lives as long as the token it describes is still in the box,
				 * and the test is on the token's WORD rather than the run it was recorded
				 * with: the run carries the token's trailing space, so the ordinary buffer
				 * an operator ends up with — `/credential SECRET`, or the masked citation —
				 * does not contain it, and testing the run cleared the record at the first
				 * real edit (QA round 9, Q16: the draft was then prose and the secret went
				 * out as message text). The ARM is not that event either: it is the token's
				 * own consequence, which is why it clears its sibling and not this.
				 */
				if (
					pickedToken.current !== null &&
					!next.buffer.includes(pickedToken.current.trim())
				) {
					pickedToken.current = null;
				}
				if (
					cancelledToken.current !== null &&
					!next.buffer.includes(cancelledToken.current.text.trim())
				) {
					cancelledToken.current = null;
				}
				setCapture(next.capture);
				setNewMessage(next.buffer);
				persistDraft(next.capture, next.buffer);
			},
			[persistDraft, setCapture, setNewMessage],
		);

		/**
		 * Commit a programmatic inline quote mutation (`insert`, `clear`, `cut`,
		 * `paste`, atomic `Backspace`/`Delete`, `Undo`/`Redo`, or `drag-move`)
		 * while keeping `bufferNow`, `repliesRef`, and any live `/credential`
		 * capture synchronized synchronously so neither rapid same-tick quote
		 * calls nor an active masked secret capture can lose state.
		 */
		const commitQuoteBufferChange = useCallback(
			(args: {
				prevBuffer: string;
				nextBuffer: string;
				nextReplies: Reply[];
				nextCaret: number;
				syncReplies?: boolean;
				markInput?: boolean;
			}): number => {
				const {
					prevBuffer,
					nextBuffer,
					nextReplies,
					syncReplies = true,
					markInput = false,
				} = args;
				let resolvedCapture = shiftCaptureForQuoteEdit(
					captureRef.current,
					prevBuffer,
					nextBuffer,
				);
				// While a masked credential span is actively open (`isTyping`), keep
				// the caret at the span's end so `onSelect` -> `syncCapture` never
				// abandons the live secret, and let `persistDraft` skip draft writes.
				let resolvedCaret = args.nextCaret;
				if (isTyping(resolvedCapture) && resolvedCapture.typingAt !== null) {
					resolvedCaret =
						resolvedCapture.typingAt + charsOf(resolvedCapture.value).length;
				} else if (isArmed(resolvedCapture)) {
					resolvedCapture = syncCapture(
						resolvedCapture,
						nextBuffer,
						resolvedCaret,
						"arrival",
					);
				}
				bufferNow.current = nextBuffer;
				repliesRef.current = nextReplies;
				captureOwnedBuffer.current = nextBuffer;
				if (resolvedCapture !== captureRef.current) {
					captureRef.current = resolvedCapture;
					setCapture(resolvedCapture);
				}
				if (conversationId && syncReplies) {
					syncInlineReplies(conversationId, nextReplies);
				}
				pendingCaret.current = resolvedCaret;
				pendingSelectionRef.current = null;
				lastSelectionRef.current = {
					touched: true,
					start: resolvedCaret,
					end: resolvedCaret,
				};
				setCaret(resolvedCaret);
				setFieldSelection({ start: resolvedCaret, end: resolvedCaret });
				setNewMessage(nextBuffer);
				persistDraft(resolvedCapture, nextBuffer);
				if (markInput && nextBuffer) onComposerInput?.();
				return resolvedCaret;
			},
			[
				conversationId,
				onComposerInput,
				persistDraft,
				setCapture,
				setNewMessage,
				syncInlineReplies,
			],
		);

		/*
		 * A WHOLE-BUFFER REPLACEMENT ENDS A LIVE CAPTURE, and this is the teardown
		 * the reference states twice over (`Editor.load_text`, `editor.py:7033-7099`:
		 * `_abandon_credential_typing("gone")` + `_disarm_credential("gone")`,
		 * naming "a history recall, a restored draft, a `/reload` hand-back, a
		 * sidebar session switch").
		 *
		 * What it looked like without it, reproduced against the real module (code
		 * review round 1, BLOCKER 1): with a masked capture open, an ArrowUp recalled
		 * a prompt into the box, the capture went on reporting TYPING, the operator's
		 * next characters were masked into the STALE value, and Enter minted
		 * `[Credential #1, 7 chars]` over the recalled prompt — deleting their text —
		 * with the stale secret then stored into whichever conversation was current.
		 * The buffer, the mask and the value had stopped describing the same thing,
		 * silently, in the one direction this feature must never fail.
		 *
		 * DROPPED RATHER THAN RE-SYNCED, which is the conservative half the reference
		 * chose: routing this through `syncCapture(..., "arrival")` re-anchors the arm
		 * onto whatever `/credential` the arriving text happens to contain, so a
		 * recalled prompt that merely MENTIONED the command swallowed the next
		 * ordinary paste as a secret, unrecoverably (review round 2, R6b/R6c; QA
		 * round 2, Q4). Failing toward "not armed" costs one retype; failing the
		 * other way cannot be undone.
		 *
		 * `captureOwnedBuffer` is what makes this an EXTERNAL write rather than every
		 * write: `applyCapture` stamps the buffer it wrote and the mirrored DOM change
		 * stamps the buffer it produced, so anything that arrives here without a
		 * stamp came from a history recall, a draft restore, a session switch, a
		 * transcription, a slash plan or a submit's clear — the four triggers the
		 * reference names plus the two this composer adds.
		 *
		 * A layout effect rather than a passive one, so the drop lands in the same
		 * commit as the text: no frame exists in which the buffer says one thing and
		 * the capture another, and no keystroke can arrive in between.
		 */
		useLayoutEffect(() => {
			if (captureOwnedBuffer.current === newMessage) return;
			captureOwnedBuffer.current = newMessage;
			if (!isArmed(captureRef.current)) return;
			setCapture(IDLE_CAPTURE);
			setDisclosure(null);
		}, [newMessage, setCapture, setDisclosure]);

		/*
		 * A CONVERSATION SWITCH RETIRES BOTH HALVES, the payload map included.
		 *
		 * The teardown above drops the capture, which is what stops a stale value
		 * being stored; the map is the other half, and it belongs to the buffer that
		 * is going away. Kept, a payload minted in conversation A can be cited by
		 * conversation B's restored draft the moment the two happen to contain the
		 * same marker text — and it would be stored into B, which is precisely the
		 * "stale value stored into whichever session is current" failure.
		 */
		// biome-ignore lint/correctness/useExhaustiveDependencies: the conversation id is the event; the refs are what is written
		useEffect(() => {
			captureRef.current = IDLE_CAPTURE;
			setCapture(IDLE_CAPTURE);
			payloadsRef.current.clear();
			nextIndexRef.current = 1;
			retirePayloads.current = false;
			/*
			 * BOTH gesture records, together: they are the same kind of fact — which
			 * tokens THIS box put there — and clearing one without the other left a
			 * typed draft in the next conversation planned as a pick (review round 10,
			 * MINOR-1: `please store /credential mysecretname` answered `splice`).
			 */
			cancelledToken.current = null;
			pickedToken.current = null;
			/*
			 * The locked run's record belongs to the BOX, and the box belongs to this
			 * conversation: kept, an undo pressed in the NEXT conversation would put the
			 * previous one's draft back on screen, secret and all (code review round 2,
			 * MINOR 1).
			 */
			lockedRun.current = null;
			setDisclosure(null);
			// The held Esc is about this box's capture, which was just torn down: kept, a
			// same-length secret typed in the next conversation would open already held.
			setEscapeHeldOver(null);
			setDiscardedOver(null);
		}, [conversationId, setCapture, setDisclosure]);

		/*
		 * WHAT THE DRAFT SAYS ABOUT ITSELF, re-raised on arrival (design round 2,
		 * D2).
		 *
		 * A draft can arrive holding plaintext a credential gesture produced: one an
		 * older build persisted after an Esc unredact (retired 2026-10-22), or one a
		 * locked-run undo handed back. The teardown above clears this composer's own
		 * disclosure on a switch, so without this the draft would come back with no
		 * notice and one Enter would expose it. The count travels with the characters
		 * in the draft store and this raises the same sentence on the way back in.
		 *
		 * A subscription rather than a read of the hook's restored value, because the
		 * store is what is persisted and the store is written on every keystroke: the
		 * two are one fact (see `draftUnredacted`), and reading the store is what
		 * makes the disclosure survive a write it did not itself make.
		 *
		 * ROUND 3 STEPPED ON TWO THINGS HERE (UX round 3, U12; code review round 3,
		 * MINOR 3), and both come from the disclosure now being a count AND the text
		 * it describes:
		 *
		 *  - the raise is over the TEXT THE STORE ITSELF NAMES as the draft, and only
		 *    when the box actually holds it. Raising the bare number over whatever text
		 *    happened to be in the box is how a restored count ended up describing
		 *    characters the operator had already deleted.
		 *  - the question "does this draft disclose anything" is asked of the store's
		 *    own `getUnredactedChars`, which is the ONE owner of "0 when there is no
		 *    draft, or one that discloses nothing" — a second reader of the raw field
		 *    is a second rule, and the raw field is subscribed here only so that the
		 *    raise is reactive.
		 *
		 * Ordering is deliberate — this effect is declared AFTER the two that clear
		 * the state, so within the commit that switches conversation the clear runs
		 * first and this re-raises the incoming draft's own disclosure over it. A
		 * count of 0 (no draft, an empty draft, or a draft with nothing unredacted)
		 * is the common case and does nothing at all.
		 */
		const storedUnredactedChars = useConversationInputStore((s) =>
			conversationId ? s.getUnredactedChars(conversationId) : 0,
		);
		// Only read the raw draft string when this conversation actually carries
		// unredacted characters so ordinary keystrokes keep a stable `""` slice.
		const storedDraftText = useConversationInputStore((s) =>
			conversationId && s.getUnredactedChars(conversationId) > 0
				? s.getCurrentInput(conversationId)
				: "",
		);
		useEffect(() => {
			if (storedUnredactedChars <= 0) return;
			if (!storedDraftText || newMessage !== storedDraftText) return;
			if (disclosureRef.current?.over === storedDraftText) return;
			setDisclosure({ chars: storedUnredactedChars, over: storedDraftText });
		}, [storedUnredactedChars, storedDraftText, newMessage, setDisclosure]);

		/*
		 * ANY EDIT RETIRES THE DISCLOSURE (UX round 3, U12; code review round 3,
		 * MINOR 1). This is the half that was missing: the sentence described the text
		 * the Esc produced, and an edit produces different text — one Backspace left it
		 * claiming eleven characters over seven, and clearing the box left the rendered
		 * sentence up, because the old effect only ever RAISED (`if (stored <= 0)
		 * return`, and nothing else could lower it) while the next keystroke re-persisted
		 * the stale count beside the new prose. Retiring on the edit itself is what makes
		 * the rendered sentence and the persisted count agree: the derivation guards the
		 * render in this same commit, and this clears the state so the write that follows
		 * cannot carry it either.
		 *
		 * A layout effect, so the retirement lands before the browser paints the edited
		 * buffer, and declared after the restore effect so a restored draft is not
		 * retired by the adoption of its own text.
		 */
		useLayoutEffect(() => {
			const held = disclosureRef.current;
			if (held && held.over !== newMessage) setDisclosure(null);
		}, [newMessage, setDisclosure]);

		/*
		 * AND THE CLEAR'S SENTENCE RETIRES THE SAME WAY (UX round 1, U2): the words
		 * describe ONE buffer — the one the `x` produced — and the first edit makes them
		 * stale, so they go by the same rule the disclosure uses rather than on a timer.
		 * Declared here, beside its sibling, because the two are one mechanism applied to
		 * two facts.
		 */
		useLayoutEffect(() => {
			const held = clearedReferenceRef.current;
			if (held && held.over !== newMessage) setClearedReference(null);
		}, [newMessage, setClearedReference]);

		/*
		 * The map is retired with the BUFFER, never ahead of it (code review round
		 * 1, MINOR-5). `retirePayloads` is the submit's request; this is the commit
		 * that honours it, once nothing in the box still cites a payload — so the box
		 * can never paint a raw marker no map entry backs, and an Enter in that
		 * window can never send a dangling citation.
		 *
		 * `retireRequest` is the second trigger: a request that lands after the box has
		 * already emptied (an answered aside) is honoured in its own commit instead of
		 * at the next edit. Firing early is safe by construction, because the cited-
		 * payload check above still refuses while the box cites anything.
		 */
		// biome-ignore lint/correctness/useExhaustiveDependencies: `retireRequest` is a trigger, not a value the body reads - it only makes a request written after the box emptied be seen in its own commit
		useEffect(() => {
			if (!retirePayloads.current) return;
			if (citedPayloads(newMessage, payloadsRef.current.values()).length > 0)
				return;
			payloadsRef.current.clear();
			nextIndexRef.current = 1;
			retirePayloads.current = false;
		}, [newMessage, retireRequest]);

		/*
		 * The session's stored names, fetched when the capture ARMS (§7.2).
		 *
		 * Fired once per session rather than per keystroke, and its failure is
		 * silent on purpose: the guard's job is to avoid silently REPLACING a live
		 * credential, and a name list that could not be read narrows it to
		 * probability — which is the state the TUI documents as the honest degrade —
		 * rather than being a reason to refuse a capture whose secret is already out
		 * of the buffer.
		 */
		useEffect(() => {
			if (capture.arm === null || !credentialSessionId) return;
			if (fetchedNamesFor.current === credentialSessionId) return;
			fetchedNamesFor.current = credentialSessionId;
			void desktopResult<unknown>({
				op: "sessions.credential",
				sessionId: credentialSessionId,
				action: "list",
			})
				.then((answer) => {
					sessionNamesRef.current = credentialNamesFrom(answer);
				})
				.catch(() => {
					/* Keep whatever is cached; see the comment above. */
				});
		}, [capture.arm, credentialSessionId]);

		/**
		 * The capture's answer to a SUBMIT — the ONE rule the key and the button
		 * share (design round 1, D1; QA round 1, Q4).
		 *
		 * The composer already states this invariant about its own planning
		 * ("the SAME planner the Enter key consults, so the Send button and the key
		 * cannot disagree"), and on this one state they did: `planFor` knows about
		 * slash commands and nothing about the capture, so Enter minted the pill and
		 * the Send button submitted the MASK CELLS as the message — the operator's
		 * secret unreachable, a citation the model cannot use, and the notice still
		 * claiming to mask a box that was now empty. Traced in the design round from
		 * the button's own DOM press.
		 *
		 * Three outcomes, and every one of them is one the operator can see:
		 *
		 * - a NON-EMPTY span mints, exactly as Enter does, and the send does not
		 *   happen (the pill is one keystroke from leaving, and the notice has been
		 *   saying what the gesture is);
		 * - an EMPTY span answers `false`, which falls through to the same planner
		 *   Enter falls through to, so `/credential ` + Send reaches the picker —
		 *   the door §1 keeps open for the store, the list and the forget verbs;
		 * - nothing open answers `false` and the send is an ordinary send.
		 *
		 * What is NOT an outcome any more: submitting mask cells, submitting a
		 * half-captured secret, or doing nothing at all with no explanation. The
		 * empty-span case used to be the quiet one — `/credential ` + Send reached
		 * `planFor`, which dispatched `/credential` with the mask cells as its
		 * arguments and let the dispatcher refuse it, leaving the box, the store and
		 * the screen exactly as they were.
		 */
		// biome-ignore lint/correctness/useExhaustiveDependencies: the caret comes from the LIVE field at event time, not from a render value; depending on it would rebuild the key handler on every caret move
		const submitCapture = useCallback((): boolean => {
			const current = captureRef.current;
			if (!isTyping(current)) return false;
			const minted = mintTypedCredential({
				capture: current,
				buffer: newMessage,
				caret: textareaRef.current?.selectionEnd ?? newMessage.length,
				index: nextIndexRef.current,
				taken: takenCredentialNames(),
			});
			// An empty span mints NOTHING and leaves the capture open, so this
			// submit is the ordinary one (§4).
			if (!minted.minted) return false;
			applyCapture(minted);
			setDisclosure(null);
			return true;
		}, [applyCapture, newMessage, takenCredentialNames, setDisclosure]);

		/*
		 * `true` when this keypress belonged to the capture.
		 *
		 * Returning `false` is a real answer and not a miss: an Enter over an EMPTY
		 * span falls through to submit, which is what `/credential ` + Enter means —
		 * the token reaches the dispatcher and the existing picker opens, which is
		 * how the store, the list and the forget verbs stay reachable (§1).
		 */
		const handleCredentialKeyDown = useCallback(
			(event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
				const current = captureRef.current;
				if (!isTyping(current)) return false;
				const field = event.currentTarget;
				const selection = {
					start: field.selectionStart ?? newMessage.length,
					end: field.selectionEnd ?? newMessage.length,
				};

				/*
				 * THE SEND KEY, THROUGH THE ONE PREDICATE. A bound chord confirms
				 * the capture exactly as Enter does (the predicate treats the chord
				 * as Enter); the capture consumes the press and the message path
				 * never sees it, so no delivery mode travels with it.
				 */
				if (
					sendKeyOf(
						{
							key: event.key,
							shiftKey: event.shiftKey,
							ctrlKey: event.ctrlKey,
							metaKey: event.metaKey,
							altKey: event.altKey,
							isComposing: event.nativeEvent.isComposing,
							keyCode: event.keyCode,
						},
						sendChordBindings(
							useUiPreferencesStore.getState().shortcutBindings,
						),
					)
				) {
					return submitCapture();
				}

				if (event.key === "Escape") {
					/*
					 * THE FIRST ESC ON A SPAN WITH CHARACTERS IS CLAIMED AND CHANGES NOTHING
					 * (operator-approved fix, 2026-10-22). It used to unredact the value into
					 * the buffer, and `applyCapture` below persists the buffer — so a cancelled
					 * credential reached `localStorage` in plaintext. The mask, the value and
					 * the draft stay exactly as they were; only the notice changes, to name what
					 * the second press does. Claimed (`true`) so the press does not fall through
					 * to the composer's other Escape meanings while a capture is open.
					 */
					if (escapeHolds(current) && !escapeIsHeld(newMessage, current)) {
						setEscapeHeldOver({ buffer: newMessage, value: current.value });
						return true;
					}
					const discarding = current.value !== "";
					const cancelled = cancelTypedCredential(current, newMessage);
					if (!cancelled.cancelled) return false;
					/*
					 * THE TOKEN THIS CANCEL LEAVES INERT, remembered so the SUBMIT seam treats
					 * the words written after it as the operator's prose rather than as the
					 * command's argument (UX round 2, U9): `/credential ` + Esc + `mysecretname`
					 * + Enter must send the sentence, not eat it. Recorded at the cancel because
					 * the cancel is the only place that knows which token was the gesture.
					 *
					 * The token is LEFT in the box rather than removed (design review round 1,
					 * D6): it is what the operator typed, an empty-span cancel has always left
					 * it, and removing it would make the two cancels look different for one
					 * gesture. It is inert, not re-armed (the no-re-arm rule above), and the
					 * discard line below says what happened to the value.
					 */
					cancelledToken.current = cancelled.token;
					/*
					 * THE DISCLOSURE IS ALWAYS CLEARED. A cancel discards (`cancelTypedCredential`)
					 * and puts nothing in the box for a sentence to warn about. Cleared BEFORE
					 * `applyCapture`, which persists the draft with `disclosureOver` this buffer,
					 * so a disclosure read back from a pre-fix draft cannot ride the post-cancel
					 * write (design round 2, D2; code review round 3, MINOR 2).
					 */
					setDisclosure(null);
					if (discarding) setDiscardedOver(cancelled.buffer);
					applyCapture(cancelled);
					return true;
				}

				if (event.key === "Enter") {
					// shift+Enter. An explicit newline ENDS the capture rather than
					// being masked: the masked span is a contiguous run of cells and a
					// newline inside it desynchronises the mint's splice. Composing
					// prose around the pill is what the keystroke is for; a multi-line
					// secret arrives through the paste route instead.
					applyCapture(typeIntoCapture(current, newMessage, selection, "\n"));
					return true;
				}

				if (event.key === "Tab") {
					// Swallowed: a secret has no completions, and a literal tab inside
					// one is far more likely to be a reach for a picker that is not
					// there than an intent to leave the composer mid-capture.
					return true;
				}

				/*
				 * THE GATE IS PRINTABLE CHARACTERS, NEVER KEY NAMES. Textual spells
				 * punctuation keys as words (`minus`, `full_stop`), so a `len(key) == 1`
				 * gate masks letters and digits while every punctuation character falls
				 * straight into the document — measured in the TUI: the canary
				 * `zQ7-TYPED-LEAK-CANARY-4417` rendered as
				 * `•••-TYPED-LEAK-CANARY-4417`. Real credentials are full of `-`, `_`,
				 * `.` and `/`, so that gate leaked almost every actual secret while
				 * looking correct against an alphanumeric test value. Here the test is
				 * one code point of `event.key` with no modifier held, which is the
				 * printable payload rather than the key's name.
				 */
				const printable =
					Array.from(event.key).length === 1 &&
					!event.ctrlKey &&
					!event.metaKey &&
					!event.altKey &&
					!event.nativeEvent.isComposing;
				if (!printable) return false;
				applyCapture(
					typeIntoCapture(current, newMessage, selection, event.key),
				);
				return true;
			},
			[
				newMessage,
				applyCapture,
				// The submit rule the Enter branch shares with the Send button: one
				// function, so the two gestures cannot drift apart again. It carries
				// `takenCredentialNames` itself, which is why that is no longer a
				// dependency here.
				submitCapture,
				setDisclosure,
				escapeIsHeld,
			],
		);

		/*
		 * NO ADOPTION EFFECT LIVES HERE ANY MORE, and that is the point of the change:
		 * a refused payload used to arrive as two props (text and file paths) that this
		 * component merged into the box in a layout effect, which only worked while the
		 * component that sent it stayed mounted. The payload now returns through the
		 * store that owns the composer, so text, chips and quotes arrive together and
		 * the box is already correct by the time it renders - including on the
		 * New-chat path, where the composer that pressed Send is unmounted before the
		 * failure lands.
		 */

		/*
		 * What Enter should do with this draft, decided by the pure planner — the ONLY
		 * place that answers it (see `slash-submit.ts`'s "one decision" note).
		 *
		 * Both halves of `enabled` matter: a command needs the feature ON and
		 * somewhere to hand it. With neither, the planner answers `send`, so nothing
		 * is ever spliced on a path that could not run it.
		 */
		const planFor = useCallback(
			(draft: string, at: number, gesture: "typed" | "pick" = "typed") =>
				planSlashSubmission({
					gesture,
					draft,
					caret: at,
					commandNames: slash.commandNames,
					promptCommands: slash.promptCommands,
					// The two halves of "this command's trailing text is its
					// argument": a free-text prompt, or a value chosen from a list.
					// Both are registry-derived; the planner takes the union — and
					// `armedOnlyCommands` narrows it further, from main's own arming
					// work, which this branch's rule composes with rather than
					// replaces.
					armedOnlyCommands: slash.armedOnlyCommands,
					valueArgumentCommands: slash.valueArgumentCommands,
					// The registry's own declaration of an argument, which is the
					// only one of the three vocabularies `/login`, `/logout`,
					// `/credential`, `/stop`, `/fast` and `/move` appear in.
					argumentCommands: slash.argumentCommands,
					/*
					 * The WIRE's own vocabulary, and the authority the three sets above
					 * approximate: `argument_shape` + `argument_words` are what the messages
					 * endpoint's admission rule is written against, so a row that publishes
					 * them decides whether the text after it is its argument — and
					 * `prefixes_text` is the free-text half the endpoint asks first.
					 * Absent on a backend older than the fields, which is why the
					 * approximations stay wired beside them rather than being replaced.
					 */
					argumentShapes: slash.argumentShapes,
					prefixingCommands: slash.prefixingCommands,
					/*
					 * The capture's own words, so a mid-draft `/credential <secret>` plans as
					 * the COMMAND instead of as a message. The words are the module's, not
					 * this file's, and they are handed over unchanged: a word nobody named
					 * there cannot be locked by accident, and a spelling added there is a
					 * locked word here without a second edit. See `slash-submit.ts`'s
					 * `lockedWordPlan` for why the direction this decides is the safe one —
					 * a refused command in front of the user rather than a secret in the
					 * transcript.
					 */
					commandLockedWords: CREDENTIAL_LOCKED_WORDS,
					/*
					 * WHICH WORD'S RUN THIS DRAFT IS CARRYING, when a PASTE brought it in and the
					 * pasted run is still in the draft; NOTHING for a draft the app never exposed.
					 * An Esc cancel used to hand its word over too, while the characters it
					 * restored stood in the box; it restores none now (2026-10-22), so only the
					 * paste route remains. See `carriesPastedRun` and `lockedWordPlan`.
					 */
					unmaskedRunWord: carriesPastedRun(draft)
						? pastedRun.current?.word
						: undefined,
					nameListCommands: slash.nameListCommands,
					enabled: slash.available && Boolean(onSlashCommand),
				}),
			[
				slash.commandNames,
				slash.promptCommands,
				slash.armedOnlyCommands,
				slash.valueArgumentCommands,
				slash.argumentCommands,
				slash.argumentShapes,
				slash.prefixingCommands,
				slash.nameListCommands,
				slash.available,
				onSlashCommand,
			],
		);

		/**
		 * Put a line in the box and say what the key DID NOT do.
		 *
		 * Both staging paths — a free-text command reassembled by Enter, and an
		 * armed-only command hoisted by a pick — write the box and the caret the same
		 * way, and both owe the user a sentence about a draft that changed under them.
		 * One helper, so a stage that silently rewrites what somebody typed cannot
		 * exist beside one that explains itself.
		 */
		const stage = useCallback(
			(text: string, at: number, note: string) => {
				pendingCaret.current = at;
				setNewMessage(text);
				setCaret(at);
				onSlashNote?.(note);
			},
			[onSlashNote, setNewMessage],
		);

		/**
		 * The planner, with §5's one exception in front of it.
		 *
		 * AFTER AN ESC CANCEL THE TEXT THE OPERATOR SEES IS WHAT GETS SENT (QA round
		 * 1, Q2). The draft still begins with the inert `/credential`, and the planner
		 * used to read it as a COMMAND: the picker opened, nothing was sent, and
		 * mid-prose the dispatcher stripped the operator's words out of their sentence.
		 *
		 * Scoped to the token the composer KNOWS it just cancelled, which is why the
		 * predicate is `holdsCancelledToken` rather than a flag: it matches the exact
		 * run at the exact arrival offset, so any edit that moves it ends the
		 * exception and the token is the dispatcher's again. That leaves today's
		 * behaviour for the case it exists for — `/credential <args>` submitted with
		 * no capture still routes through the dispatcher, which refuses the
		 * arguments, so a secret can never land in command text.
		 *
		 * An EMPTY-span cancel reports its token too (UX round 2, U9), so it is
		 * covered by the same rule: `/credential ` + Esc + `mysecretname` + Enter
		 * used to dispatch the command, eat those words as its argument and strip
		 * them out of the box. `/credential ` + Enter with NO escape at all is
		 * untouched — nothing was cancelled, so the planner still routes it to the
		 * picker, the door §1 keeps open for the store, the list and the forget
		 * verbs.
		 */
		/*
		 * WHICH GESTURE A DRAFT CARRIES, as a fact this box observed rather than one
		 * the buffer's text can imply.
		 *
		 * A token the operator PICKED is a command wherever it sits, and so is one this
		 * box CANCELLED and an edit then moved — the half of the operator's own report
		 * he kept ("if you don't actually hit enter on the suggested command or click
		 * it"), and the reason #238's property holds: a token that reaches the
		 * dispatcher has its arguments refused, so a secret can never land in command
		 * text. A word merely TYPED is prose unless it is the whole draft, or opens one
		 * for a command that consumes text — the planner's own rule, untouched here.
		 *
		 * THE TEST IS ON THE TOKEN'S WORD, not on the run the record was built with:
		 * `credential-capture.ts` records `buffer.slice(tokenStart, span.start)` — the
		 * token PLUS its separator, `"/credential "` — so a draft that ends in the bare
		 * token would fail a run-shaped test, fall through to prose, and send the secret
		 * as message text (review round 12, MAJOR). The empty-text record is excluded
		 * deliberately: the same module builds `text: ""` on its other branch, and
		 * `includes("")` is true for EVERY draft, so an unguarded test would make any
		 * draft the record's.
		 */
		/** The word of the record that owns a token in this draft, or null. */
		const recordWord = useCallback((draft: string): string | null => {
			const cancelled = cancelledToken.current;
			if (
				cancelled !== null &&
				cancelled.text.trim().length > 0 &&
				draft.includes(cancelled.text.trim())
			) {
				return cancelled.text.trim();
			}
			const pick = pickedToken.current;
			if (
				pick !== null &&
				pick.trim().length > 0 &&
				draft.includes(pick.trim())
			) {
				return pick.trim();
			}
			return null;
		}, []);
		const gestureFor = useCallback(
			(draft: string): "send" | "pick" | "typed" =>
				holdsCancelledToken(draft, cancelledToken.current)
					? "send"
					: recordWord(draft) === null
						? "typed"
						: "pick",
			[recordWord],
		);
		/**
		 * Whether this draft still carries the run a PASTE brought in (QA round 6, Q-1).
		 *
		 * The bytes decide, not the history, with the pasted TAIL as the bytes: an edit inside the
		 * word leaves the secret exposed and must stay covered, while a box that no longer
		 * holds the pasted value is prose again.
		 */
		const carriesPastedRun = useCallback((draft: string): boolean => {
			const pasted = pastedRun.current;
			return pasted !== null && standsAsToken(draft, pasted.run);
		}, []);
		const planForDraft = useCallback(
			(draft: string, at: number): SlashSubmissionPlan => {
				const draftSpans = findQuoteSpans(draft, replies);
				const { masked: maskedDraft, entries: quotePlaceholders } =
					buildQuotePlaceholders(draft, draftSpans);
				const gesture = gestureFor(maskedDraft);
				if (gesture === "send") return { kind: "send" };
				let plan =
					gesture === "pick"
						? planFor(maskedDraft, at, "pick")
						: planFor(maskedDraft, at);
				if (gesture === "pick" && plan.kind === "send") {
					const word = recordWord(maskedDraft);
					if (word !== null) {
						const index = maskedDraft.indexOf(word);
						if (index >= 0) {
							plan = planFor(maskedDraft, index + word.length, "pick");
						}
					}
				}
				if (quotePlaceholders.length === 0 || plan.kind === "send") return plan;
				// Re-hydrate unique same-length quote placeholders order-independently
				// so neither reassembled lines nor command args ever leak placeholders.
				if (plan.kind === "whole") {
					return {
						...plan,
						command: {
							...plan.command,
							args: restoreQuotePlaceholders(
								plan.command.args,
								quotePlaceholders,
								"reply-to",
							),
						},
					};
				}
				if (plan.kind === "splice") {
					return {
						...plan,
						text: restoreQuotePlaceholders(
							plan.text,
							quotePlaceholders,
							"marker",
						),
						command: {
							...plan.command,
							args: restoreQuotePlaceholders(
								plan.command.args,
								quotePlaceholders,
								"reply-to",
							),
						},
					};
				}
				if (plan.kind === "reassemble") {
					return {
						...plan,
						text: restoreQuotePlaceholders(
							plan.text,
							quotePlaceholders,
							"marker",
						),
					};
				}
				if (plan.kind === "list-open" || plan.kind === "unrecognised") {
					return {
						...plan,
						command: {
							...plan.command,
							args: restoreQuotePlaceholders(
								plan.command.args,
								quotePlaceholders,
								"marker",
							),
						},
					};
				}
				return plan;
			},
			[gestureFor, planFor, recordWord, replies],
		);
		/*
		 * The composer's syntax highlight, and the ONE gate that decides whether the
		 * transparent-text technique is in play.
		 *
		 * `slashHighlightRuns` is the pure port of the TUI's own rule
		 * (`editor.py:4232-4359`), fed the vocabularies this component already holds
		 * for the planner plus the roster snapshot the completion list's query already
		 * holds (`slash.nameChoices`) — no second vocabulary, no new request on the
		 * render path. `picking` is the list's own open state, which is what
		 * suppresses the "unknown word" tint while a word is still being chosen.
		 *
		 * `composing` is the IME half, and it is why this is one predicate rather than
		 * two: the composition string is drawn by the BROWSER, is not in the mirror,
		 * and would therefore be invisible under `text-transparent` while it is being
		 * typed. Zero runs turns both the mirror and the transparency off together, so
		 * the native path — including a squiggle the operator never asked to lose — is
		 * what an ordinary draft gets.
		 */
		const slashRuns = useMemo(() => {
			if (composing) return [];
			const runs = slashHighlightRuns({
				draft: maskedMessage,
				commandNames: slash.commandNames,
				nameListCommands: slash.nameListCommands,
				nameChoices: slash.nameChoices,
				picking: slash.open && slash.matches.length > 0,
			});
			if (runs.length === 0) return runs;
			/*
			 * THE TINT HAS TO MEAN WHAT ENTER DOES. The run rule is the TUI's, and it
			 * paints a word that OPENS the line whether or not this host will run it:
			 * on this composer a single-line draft whose trailing text the command does
			 * not own is SENT as a message (design D6 / QA Q4 — `/compact hello` wore the
			 * command tint while Enter posted it to the model). So the plan is asked
			 * here, once, and a draft Enter will not run paints nothing — which also
			 * makes two line counts of the same prose agree, since the multi-line rule
			 * below already paints nothing.
			 *
			 * The `unknown` run is narrowed the same way: `/teem` is a word whose own
			 * line the app refuses (the "unknown command" note keeps the draft), so its
			 * documented meaning — "inert text that WILL be sent" — only holds where the
			 * word is the whole line. With text after it nothing is painted.
			 */
			/*
			 * THE PLAN IS THIS MOUNT'S OWN, asked once and read by both the tint and
			 * Enter (code review round 1 MAJOR 1). No capability override here: the
			 * gate used to ask `enabled: true` so the harness's dispatcher-less
			 * composer would still paint, which let a commands-off mount show a
			 * tinted word Enter posts as prose. `planFor` knows this mount's
			 * capability, and the harness supplies its half of it.
			 */
			const plan = planFor(maskedMessage, caret, "typed");
			return runsMatchingPlan(runs, maskedMessage, {
				sendsAsWritten: plan.kind === "send",
			});
		}, [
			maskedMessage,
			caret,
			composing,
			planFor,
			slash.commandNames,
			slash.nameListCommands,
			slash.nameChoices,
			slash.open,
			slash.matches.length,
		]);
		/*
		 * THE `$skill` INK, merged AFTER the plan gate above rather than through it —
		 * and the order is load-bearing, not tidiness. A `$research fix this` draft
		 * goes to the model on Enter (`plan.kind` is `send`), so `runsMatchingPlan`
		 * blanks every run of it: a skill run merged before that gate would blank
		 * exactly the primary case this tint exists for.
		 *
		 * THE SURFACE GATE IS THE PLAN Enter USES (`planForDraft`), because a skill
		 * only expands on a draft that reaches the send seam. `/team delivery
		 * $research` dispatches a command and the argument is admitted by the
		 * backend; no skill attaches, so no ink claims one. A leading slash word the
		 * planner treats as prose still paints — Enter sends it, and the seam
		 * expands it. `skill-highlight.ts` carries the whole surface argument.
		 *
		 * The rest are the inputs `skill-highlight.ts` judges on: the draft, the
		 * vocabulary the popup reads (one vocabulary, no second request), whether
		 * that answer is settled, and whether the list is open on the token — which
		 * suppresses the UNRESOLVED ink only (a resolved name paints through, see
		 * `spec-reconciliation.md` §2).
		 */
		const skillRuns = useMemo(() => {
			if (composing) return [];
			return skillHighlightRuns({
				draft: maskedMessage,
				vocabulary: skills.vocabulary,
				settled: skills.settled,
				picking: skills.open,
				expands: planForDraft(newMessage, caret).kind === "send",
			});
		}, [
			maskedMessage,
			newMessage,
			caret,
			composing,
			skills.vocabulary,
			skills.settled,
			skills.open,
			planForDraft,
		]);
		const composerRuns = useMemo(
			() => [...slashRuns, ...skillRuns],
			[slashRuns, skillRuns],
		);
		const highlighting = highlightPaints(composerRuns);

		const runRename = useCallback(
			async (
				command: SlashCommandInvocation,
				original: { text: string; caret: number },
				remaining: { text: string; caret: number },
			) => {
				if (!onSlashCommand) return;
				const field = textareaRef.current;
				const draftRow = () =>
					conversationId
						? useConversationInputStore.getState().inputByConversation[
								conversationId
							]
						: undefined;
				const write = ({ text, caret: at }: typeof original) => {
					bufferNow.current = text;
					pendingCaret.current =
						field?.value === text && field.selectionStart === at ? null : at;
					setNewMessage(text);
					setCaret(at);
				};
				// A rename owns only its token, never the surrounding draft or chips.
				// Retire it at the gesture; there is no text write on a successful reply.
				const beforePick = draftRow();
				slash.close();
				write(remaining);
				const afterPick = draftRow();
				const outcome = await onSlashCommand(command);
				if (outcome !== "retained" && outcome !== "not-a-command") return;
				// Even an edit back to the same string (or a chip change) replaces
				// the row and makes that edit, not this old request, the owner.
				if (draftRow() !== afterPick) return;
				if (
					field &&
					field === textareaRef.current &&
					conversationIdRef.current === conversationId
				) {
					if (
						bufferNow.current === remaining.text &&
						// A same-tick refusal may precede React committing the clear.
						(field.value === remaining.text || field.value === original.text)
					) {
						write(original);
					}
				} else if (
					conversationId &&
					afterPick !== beforePick &&
					afterPick?.currentInput === remaining.text
				) {
					// The original field is gone or belongs to another session. Write
					// only the origin row; its revision also notifies a remounted box.
					useConversationInputStore
						.getState()
						.setComposerText(conversationId, original.text);
				}
			},
			[conversationId, onSlashCommand, setNewMessage, slash.close, textareaRef],
		);

		/**
		 * Carry out a plan that is not a plain send, and decide what the box holds
		 * afterwards.
		 *
		 * EVERY non-`send` plan lands here, `whole` included: a whole-draft command is
		 * a consequence of the caret rule, not a different route, and giving it one
		 * (a submit that re-examined the raw text one layer down) is exactly how a
		 * two-line draft was dispatched as `/usage` with line 2 as its argument (QA
		 * round 2, Q4). The command is handed on as the planner parsed it, so nothing
		 * here can disagree with the planner about what the draft is.
		 *
		 * The outcome contract is the dispatcher's, unchanged: `consumed` means the
		 * command ran, so the token is gone and whatever survives it stays;
		 * `retained` and `not-a-command` mean it did NOT run, so the ORIGINAL draft
		 * comes back in full, token included. Restoring rather than deleting is the
		 * whole point — a splice that produced no note and no run would be a silent
		 * deletion of text the user typed.
		 */
		const applyPlan = useCallback(
			async (
				plan: Exclude<SlashSubmissionPlan, { kind: "send" }>,
				draft: string,
				at: number,
				submitted = draft,
			) => {
				/*
				 * A WIRING GUARD THAT IS NO LONGER VACUOUS (code review round 2, MINOR 5). It used to
				 * be justified by "a non-`send` plan only exists with a dispatcher", and the locked
				 * rule is now asked BEFORE the capability flag — deliberately, so that a host which
				 * cannot run a command cannot send the secret either (the F2 decision, held closed).
				 * `enabled` is `slash.available && Boolean(onSlashCommand)`, so a composer with NO
				 * dispatcher can hold a locked plan, and this line is what the press meets: the box
				 * is left exactly as the user typed it, nothing is sent and no note is raised, which
				 * is the closed direction but a silently dead Enter. Production always wires the
				 * dispatcher (`chat-content.tsx`, `chat-page.tsx`), so the state is reachable only
				 * from a harness that mounts the composer alone — which is why the guard stays a
				 * guard rather than becoming a refusal that restores the draft (round 1 NIT-3).
				 */
				const runSlashCommand = onSlashCommand;
				if (!runSlashCommand) return;
				/*
				 * A `/model` SUBMISSION NAMING A ROW THAT NEEDS A SIGN-IN IS THE CONNECT
				 * GESTURE, NOT A SWITCH (UX round 1, U2).
				 *
				 * The inline `/model` list used to switch the session onto the very row it
				 * labelled `needs sign-in` — the stranded state this feature exists to
				 * remove — while the same row picked from the dialog started the Connect
				 * flow. The two surfaces now read ONE rule (`rowAuthOf`'s answer, in
				 * `model-catalogue-listing.ts`) through the spelling each route can
				 * actually see: here the inline rows' own `connected`, which
				 * `commands.entities` publishes resolved, so only an explicit false is a
				 * claim about auth (`connectProviderForSelector` states that half).
				 *
				 * The command is NOT consumed and nothing is sent: the box keeps the text
				 * the user wrote, the dialog opens on the row's provider, and once the
				 * sign-in lands the same submission switches for real — the same
				 * recovery loop the dialog's own interception leaves.
				 *
				 * `whole` and `splice` are the two kinds that RUN a command; the branch
				 * sits before the generic run below so no other path had to move.
				 */
				if (plan.kind === "whole" || plan.kind === "splice") {
					const spec = slash.commands.find(
						(command) =>
							command.name === plan.command.name ||
							command.aliases.includes(plan.command.name),
					);
					if (spec?.destination === "session.rename") {
						await runRename(
							plan.command,
							{ text: draft, caret: at },
							plan.kind === "whole" ? { text: "", caret: 0 } : plan,
						);
						return;
					}
					const selector = pyTrim(plan.command.args ?? "");
					if (spec?.destination === "session.model" && selector) {
						const provider = connectProviderForSelector(
							slash.argumentList.rows,
							selector,
						);
						if (provider) {
							useConnectProviderStore
								.getState()
								.openConnect({ providerId: provider });
							return;
						}
					}
					/*
					 * `/tag` OPENS ITS LIST; IT IS NOT RUN FROM THE SUBMIT.
					 *
					 * The destination is renderer-local: the tag list is the composer's own
					 * inline surface, a pick toggles through the assignment hook, and the
					 * backend has no `/tag` command to post. A submit is therefore the
					 * gesture that OPENS the list, never the mutation.
					 *
					 * With no argument, write the trailing space the argument phase needs
					 * at the token's own span (`replaceSpan`), so prose before and after it
					 * survives. With an argument, leave the draft byte-identical and clear
					 * the dismissed latch: the list reopens on the query already typed,
					 * and nothing has been toggled by the Enter that opened it.
					 */
					if (spec?.destination === "session.tags") {
						/*
						 * `reopen()` runs in BOTH branches. A bare `/tag ` after Escape
						 * rewrites the draft to the same bytes, so `setNewMessage` bails, the
						 * phase key is unchanged and the dismissed latch would keep the list
						 * closed: Enter neither sends, mutates nor reopens (review F3).
						 */
						if (!pyTrim(plan.command.args ?? "")) {
							const start = plan.kind === "splice" ? plan.start : 0;
							const end = plan.kind === "splice" ? plan.end : draft.length;
							const opened = replaceSpan(draft, start, end, `/${spec.name} `);
							pendingCaret.current = opened.caret;
							setNewMessage(opened.text);
							setCaret(opened.caret);
						}
						slash.reopen();
						return;
					}
				}
				if (plan.kind === "list-open") {
					// The roster owns the next Enter — but only while it can give a row.
					// While the list is up with rows in it, nothing is submitted and
					// nothing is rewritten: the TUI's own exception
					// (`editor.py:8219-8222`), the name is picked from the autofill
					// first. Dismissed or empty, the same plan was a DEAD Enter —
					// nothing ran, nothing sent, no note — so say what the key is
					// waiting for (round 1 UX U5).
					if (slash.open && slash.matches.length > 0) return;
					onSlashNote?.(
						t("ui.chat.composer_notes.slash_needs_name", {
							command: plan.command.name,
						}),
					);
					return;
				}
				if (plan.kind === "unrecognised") {
					// Reported through the SAME dispatch that owns the "did you mean"
					// note, then the ORIGINAL draft comes back whole: the misspelling
					// is the thing the user has to fix, so consuming it removes the
					// only copy of it (round 1 UX U8).
					await runSlashCommand(plan.command);
					pendingCaret.current = at;
					setNewMessage(draft);
					setCaret(at);
					return;
				}
				if (plan.kind === "reassemble") {
					// Staged, never submitted: the user reads the assembled line and
					// sends it themselves. The box changing IS the guard against
					// guessing which trailing words are a name — but a user who pressed
					// Enter twice has no other signal that their sentence MOVED and the
					// key did not send, so say it (round 1 UX U7).
					stage(
						plan.text,
						plan.caret,
						/*
						 * The REASSEMBLY's own sentence, from the helper that owns it: the quote's
						 * punctuation is `stagedSentence`'s (QA round 2, Q2-2) and the pane
						 * clause is the dispatcher's own, shared with the arming note — the
						 * clause this line was missing while its sibling already carried it
						 * (review F3). It keeps its own verb because the two answers are to
						 * different gestures: "again" is what tells a user who just pressed
						 * Enter that their sentence moved rather than sent (round 1 UX U7).
						 */
						reassembledNote(plan.text.trim(), paneHasSession),
					);
					return;
				}
				const sideCommand =
					plan.command.name === "btw" || plan.command.name === "bytheway";
				const draftRow = () =>
					conversationId &&
					useConversationInputStore.getState().inputByConversation[
						conversationId
					];
				const submittedRow = sideCommand && draftRow();
				const outcome = await runSlashCommand(plan.command);
				// A side snapshot may await a cold owner. Its receipt owns
				// the submitted revision, never an edit back to the same words.
				if (
					sideCommand &&
					(draftRow() !== submittedRow ||
						bufferNow.current !== submitted ||
						conversationIdRef.current !== conversationId)
				)
					return;
				// The store already replaced the command on this draft's key.
				// Clearing or restoring the box here would overwrite that edit.
				if (outcome === "draft-applied") return;
				if (outcome === "consumed") {
					const text = plan.kind === "whole" ? "" : plan.text;
					const next = plan.kind === "whole" ? 0 : plan.caret;
					if (plan.kind === "whole" && conversationId && replies.length > 0) {
						rememberQuoteGraveyard(conversationId, replies);
						const remainingReplies = pruneOrphanedInlineReplies("", replies);
						if (remainingReplies !== replies) {
							syncInlineReplies(conversationId, remainingReplies);
						}
					}
					pendingCaret.current = next;
					setNewMessage(text);
					setCaret(next);
					/*
					 * A LOCKED RUN OWES THE USER TWO THINGS NO OTHER OUTCOME OWES (design round
					 * 1, D1/D2; UX round 1, U2/U3; code review, F4).
					 *
					 * A SENTENCE, because the words after the token are now the command's argument
					 * and the dispatcher strips it — nothing stored, nothing sent, and the box
					 * quietly shorter while a dialog opens asking for a Name and a Value as though
					 * nothing had been typed. It reaches the transcript through the same note idiom
					 * the staged and list-open paths use, and it never echoes the value.
					 *
					 * AND A WAY BACK, because the tail is not run and not kept: this records the
					 * draft the run consumed, which `handleLockedRunUndo` puts back on the key the
					 * sentence names. Recovery, not data loss, for a pasted value (the clipboard
					 * still holds it) and recovery in the only sense available for a typed one.
					 * The record is kept OUTSIDE the draft store on purpose: it is not the draft,
					 * it is what one press took from it.
					 */
					if (plan.locked === true) {
						/*
						 * THREE THINGS A LOCKED RUN OWES AND NO OTHER OUTCOME DOES (design round 1,
						 * D1/D2; UX round 1, U2/U3; code review, F4).
						 *
						 * A SENTENCE, because the words after the token are now the command's argument
						 * and the dispatcher strips it — nothing stored, nothing sent, and the box quietly
						 * shorter while a dialog opens asking for a Name and a Value as though nothing
						 * had been typed. It reaches the transcript through the same note idiom the staged
						 * and list-open paths use, and it never echoes the value.
						 *
						 * THE TWO FACTS ITS VARIANT NEEDS, both of them the caller's rather than the
						 * sentence's: whether this pane can address a session, and whether the catalogue
						 * resolves the word the run hands the dispatcher — a word it cannot resolve
						 * reaches its own `Unknown command` note and opens no dialog, so naming the
						 * dialog's fields would promise a door that never opened (code review round 2,
						 * MINOR 4). Those panes get the sentence without the fields and let the
						 * dispatcher's own refusal or miss carry why nothing ran (UX round 2, U12).
						 *
						 * AND A WAY BACK, because the tail is not run and not kept: the record holds the
						 * draft the run consumed — the AUTHOR'S characters, with a live mask unredacted
						 * (UX round 2, U8) — and `handleLockedRunUndo` puts it back on the key the
						 * sentence names. Recovery, not data loss, for a pasted value (the clipboard
						 * still holds it) and for a typed one now genuinely recovered rather than
						 * re-painted as a mask whose value is gone. The record is kept OUTSIDE the draft
						 * store on purpose: it is not the draft, it is what one press took from it.
						 */
						/*
						 * WHAT THE RECORD HOLDS, and what it refuses to hold (UX round 2, U8; review
						 * round 3, MINOR 2). `unredactedBuffer` replaces a LIVE mask with the value it
						 * stands for, so the record holds what the user typed rather than the bullets
						 * the composer painted over it.
						 *
						 * THE RUN THE WORD OWNS IS WHERE A MASK CAN LIVE, so the scan for one is scoped to
						 * that run rather than to the whole buffer: a `•` in the OPERATOR'S own prose — a
						 * bulleted sentence that happens to carry the token — is a character they typed,
						 * and it must not disarm a recovery the text can back. The cells this app paints
						 * only ever sit in the argument, and §6 persists them there, so a cell INSIDE this
						 * run is a mask whose value did not survive and a cell outside it is the operator's
						 * text. Where a mask did not survive there is no honest restore to offer and NONE
						 * IS ARMED: a box that looks recovered and holds nothing is worse than the silence
						 * it replaced — the user types beside the bullets, gets plain text, and stops
						 * looking.
						 */
						const restored = unredactedBuffer(draft, captureRef.current);
						const owned =
							plan.kind === "whole"
								? restored
								: restored.slice(plan.start, plan.end);
						const restorable = !owned.includes(MASK_CELL);
						lockedRun.current = restorable
							? {
									text: restored,
									caret: at,
									/*
									 * THE CHARACTERS THE RUN TAKES — the dispatcher's own reading of the
									 * argument, which is the span the sentence above names — because that is what
									 * the undo hands back and what the notice it raises counts (review round 3,
									 * MAJOR 1). The first source was the LIVE mask's length, and that is
									 * unreachable: a live span answers Enter by minting and never reaches this
									 * rule, so the count was always 0, the notice was never raised, and the undo
									 * put a real secret back on screen undisclosed — the one state §5 says must
									 * never be silent.
									 */
									plain: charsOf(plan.command.args).length,
								}
							: null;
						onSlashNote?.(
							lockedCommandNote(
								plan.command.name,
								{
									dialog:
										paneHasSession && slash.commandNames.has(plan.command.name),
									undo: restorable,
								},
								IS_MAC,
							),
						);
					}
					return;
				}
				pendingCaret.current = at;
				setNewMessage(draft);
				setCaret(at);
			},
			[
				onSlashCommand,
				onSlashNote,
				setNewMessage,
				slash.commandNames,
				slash.open,
				slash.matches.length,
				// The connect interception (UX round 1, U2) reads these two: the
				// registry row that says the command IS the model command, and the
				// inline list's rows, whose own `connected` it asks about.
				slash.commands,
				slash.argumentList.rows,
				runRename,
				// `/tag`'s submit re-opens the list it dismissed; the setter is a
				// stable callback, but the lint reads it off the object like the rest.
				slash.reopen,
				stage,
				// The reassembly's note carries the pane's own clause too (review F3):
				// the promise is conditioned on this pane being able to address a
				// session, which the dispatcher answers with the same value.
				paneHasSession,
				conversationId,
				replies,
				syncInlineReplies,
			],
		);

		/*
		 * Two reasons a composer refuses input, kept apart (design review round
		 * 1, D3). `unavailable` is a conversation this machine does not have, and
		 * the two used to share one placeholder, so the composer's only text read
		 * "Agent is busy" over a session that does not exist - a false statement
		 * about the state, in the one place the user is looking to find out what
		 * to do about it. They still share the REFUSAL (typing into a conversation
		 * that is gone is not a thing that can work); only the sentence differs.
		 *
		 * WHAT THEY NO LONGER SHARE IS THE CARET, and that is why the refusal is
		 * expressed as `readOnly` rather than `disabled` on the textarea below. A
		 * disabled control cannot refuse a keystroke without also dropping it:
		 * Chromium blurs the field, the caret goes to `document.body`, and on the
		 * `unavailable` arm it never comes back - `missing` is reset only when the
		 * session id changes, so the same node's predicate never flips back and
		 * the self-focus effect below never runs for that panel again. Worse, a
		 * disabled textarea cannot be focused, selected or copied, so the words
		 * the reader was in the middle of are unreachable in the one state that
		 * also tells them the conversation is gone. `readOnly` refuses the same
		 * edits (no `input` event fires) while the box keeps the caret and its
		 * text.
		 *
		 * DECLARED HERE, ABOVE EVERY CONSUMER, rather than beside the render that
		 * paints it. Every reference below sits in a callback's dependency array as
		 * well as in its body, and a dependency array is evaluated during the render
		 * that builds the callback, so a `const` declared under one is in the
		 * temporal dead zone and the component throws. The FIRST consumer is
		 * `handleSlashPick` (review round 1, MAJOR 2: the popup's click has to
		 * refuse with the same predicate the key guard uses), so that is where the
		 * declaration sits.
		 */
		const isBusy = Boolean(isLoading && currentJobId);
		/*
		 * THE SECRET TERM (see the `secretAnswer` prop's own note): a pending
		 * question that takes a credential refuses this composer the same way a
		 * conversation this machine does not have does — every door that TYPES
		 * INTO or SUBMITS the box answers to this one predicate, which is why the
		 * term lives HERE rather than beside the placeholder that shouts it.
		 *
		 * The placeholder reads it BEFORE it reads `inputDisabled`, because the two
		 * sentences are different facts: "Agent is busy" over a parked secret
		 * question would be false about the state — the agent is waiting, not busy
		 * — and would leave the reader hunting for an input that is actually one
		 * card above.
		 */
		const secretAnswerPending = Boolean(secretAnswer);
		const isInputDisabled =
			unavailable ||
			isBusy ||
			secretAnswerPending ||
			Boolean(hostNotice?.blocksInput);
		/*
		 * THE QUEUED SECRET ASK'S GUARD (see the `secretAsk` prop's note). It is NOT a
		 * refusal term: `isInputDisabled` above is untouched, because a queued ask
		 * does not close this box. The guard sits on the SEND doors instead, which is
		 * the one act the lock existed to stop.
		 *
		 * `secretConfirm` holds the LINE the user tried to send AND the field it was
		 * raised for. The value is the box's, trimmed, so `Put in secret field` posts
		 * exactly what was confirmed; the key is `secretAsk.key` at the press, so a
		 * value typed for one ask cannot be posted to a different ask that became the
		 * head while the question was up (agent review round 1, m1; QA round 1, Q2).
		 *
		 * AN EDIT RETIRES THE CONFIRM rather than riding under it: `Send as message`
		 * has no text override (`submitMessage()` sends the box), so a box edited
		 * under an open confirm would send text nobody confirmed (UX round 1, N2;
		 * agent review round 1, m4). Retiring it is the honest answer - the next
		 * press asks again, and the shape rule decides then, on the new line.
		 */
		const [secretConfirm, setSecretConfirm] = useState<{
			value: string;
			draft: string;
			key: string;
		} | null>(null);
		/*
		 * WHY THE LAST PRESS DID NOT LAND (agent review round 1, M1; UX round 1,
		 * U1; QA round 1, Q1). A real owner's refusal is written onto the ask's CARD,
		 * which is invisible while the drawer is shut, and the lock case has no card
		 * sentence at all - so the press that failed said nothing anywhere. This is
		 * the composer's own sentence for the same fact, cleared by the next edit.
		 */
		const [secretRefusal, setSecretRefusal] = useState<string | null>(null);
		/** A "Put in secret field" is in flight; the confirm's controls are disabled. */
		const [secretFilling, setSecretFilling] = useState(false);
		const secretConfirmPrimary = useRef<HTMLButtonElement | null>(null);
		/**
		 * THE ROW ITSELF, focusable while a Put is in flight (UX round 2, U7; design
		 * round 2, D13): the pressed control is disabled for that window, and a
		 * disabled control drops the keyboard to <body>, where Escape belongs to
		 * nobody. See the effect below for the one case it takes the keyboard.
		 */
		const secretConfirmGroup = useRef<HTMLFieldSetElement | null>(null);
		/*
		 * THE LATEST TEXT, for the reply that lands after the press. The confirm
		 * answers an ASYNCHRONOUS request, and the box is editable throughout it, so
		 * the clear has to compare against what the box holds NOW rather than the
		 * text the closure was built with.
		 */
		const latestText = useRef(newMessage);
		useEffect(() => {
			latestText.current = newMessage;
		}, [newMessage]);
		/*
		 * A CONFIRM BELONGS TO THE BOX IT WAS ASKED IN. The composer instance
		 * survives a conversation switch (the element is the same type in the same
		 * position), so without this the question about one conversation's password
		 * stayed over the next conversation's empty box -- and its text, which is
		 * what the answer would have posted, belonged to a draft nobody is looking at.
		 */
		// biome-ignore lint/correctness/useExhaustiveDependencies: the effect's whole trigger IS the switch; reading `conversationId` in the body would say nothing the dependency does not.
		useEffect(() => {
			setSecretConfirm(null);
			setSecretRefusal(null);
		}, [conversationId]);

		useEffect(() => {
			if (secretConfirm === null) return;
			secretConfirmPrimary.current?.focus();
		}, [secretConfirm]);

		/*
		 * THE KEYBOARD STAYS IN THE ROW WHILE THE PUT IS IN FLIGHT. Every control in
		 * it is disabled for that window, so Chromium blurs the one that was pressed
		 * and focus lands on <body>: keystrokes go nowhere, and an Escape there is
		 * claimed by nothing (measured by UX round 2, U7 and design round 2, D13).
		 * The row takes the keyboard only when it is where the press left it (or
		 * nowhere), so a click into the box mid-flight keeps the user's own choice.
		 */
		useEffect(() => {
			if (!secretFilling) return;
			const active = document.activeElement;
			if (
				active !== null &&
				active !== document.body &&
				!secretConfirmGroup.current?.contains(active)
			)
				return;
			secretConfirmGroup.current?.focus();
		}, [secretFilling]);

		/**
		 * THE LAST CONFIRM PRESS ASKED THE PANEL TO TAKE THE KEYBOARD.
		 *
		 * The retirement effect below moves focus back into the box whenever the
		 * confirm disappears - right for a dismissal, a send, and a refusal whose panel
		 * stayed out of the way. It is wrong when the same press opened a surface that
		 * took the keyboard itself (the sheet under the overlay): that write lands
		 * after the panel's own layout effect and would pull the caret out of a surface
		 * the user just asked for. One press, one answer, read once.
		 */
		const openTookKeyboard = useRef(false);

		/*
		 * THE CONFIRM IS BOUND TO ITS ASK (agent review round 1, m1; QA round 1,
		 * Q1/Q2). If the ask goes away - answered in the panel, expired, declined -
		 * or a different ask becomes the head, the question about the old one is
		 * retired with a sentence and the caret goes back to the box. Leaving it up
		 * would have made the default-focused `Put in secret field` a dead button
		 * (the ask it addressed is gone) or, worse, posted this value to another ask.
		 */
		useEffect(() => {
			if (secretConfirm === null) return;
			if (secretAsk !== null && secretAsk.key === secretConfirm.key) return;
			setSecretConfirm(null);
			setSecretRefusal(
				secretAsk === null
					? t("ui.chat.composer.secret_fill_gone")
					: t("ui.chat.composer.secret_fill_changed"),
			);
			/*
			 * THE CARET COMES BACK ONLY FROM THE ROW (agent review round 2, m-C). The
			 * retirement is not always the user's own last act - an ask answered in the
			 * panel retires it while the keyboard is in that panel (or a palette), and
			 * moving it to the box there is the same theft the lane refuses everywhere
			 * else. The row itself still counts: the effect runs before React removes it,
			 * so a press that left the keyboard on a confirm control is found by
			 * `contains` and handed back to the box.
			 */
			if (openTookKeyboard.current) {
				openTookKeyboard.current = false;
				return;
			}
			const active = document.activeElement;
			if (
				active !== null &&
				active !== document.body &&
				active !== textareaRef.current &&
				!secretConfirmGroup.current?.contains(active)
			)
				return;
			textareaRef.current?.focus();
		}, [secretAsk, secretConfirm, textareaRef]);

		/*
		 * AN EDIT UNDER THE CONFIRM RETIRES IT (see `secretConfirm`'s note), and
		 * typing is also what clears the refusal sentence: a receipt the user has
		 * started revising is no longer the answer to what they are looking at. The
		 * two are separate effects so the sentence the BINDING effect above raises
		 * survives the render that retires the confirm (a shared body would clear it
		 * on the same pass that set it).
		 */
		// biome-ignore lint/correctness/useExhaustiveDependencies: `newMessage` IS the trigger, not an input: the sentence is a receipt for the text it was raised about, and the body deliberately reads nothing.
		useEffect(() => {
			setSecretRefusal(null);
		}, [newMessage]);

		useEffect(() => {
			if (secretConfirm === null) return;
			if (newMessage.trim() === secretConfirm.draft) return;
			setSecretConfirm(null);
		}, [newMessage, secretConfirm]);

		const guardSecretSend = useCallback(
			(text: string): boolean => {
				// Strip backed inline quote markers so quote-only drafts never trigger
				// on marker characters while quoting + typing/pasting a secret STILL
				// arms the secret confirmation with the clean secret value.
				const typed = stripQuoteMarkers(text, replies).trim();
				if (!secretAsk || !typed || !looksLikeSecret(typed)) return false;
				/*
				 * A NEW ATTEMPT STARTS WITH A CLEAN FOCUS LEDGER (agent review round 3,
				 * MINOR-2). The retirement effect's first line returns when there is no
				 * confirm, so a press that ENDED one - `openTookKeyboard` set, confirm
				 * already null - leaves the flag standing; the next retirement would then
				 * skip the caret it owes the box, once, for a press it never belonged to.
				 */
				openTookKeyboard.current = false;
				setSecretConfirm({
					value: typed,
					draft: text.trim(),
					key: secretAsk.key,
				});
				return true;
			},
			[secretAsk, replies],
		);

		const cancelSecretConfirm = useCallback(() => {
			setSecretConfirm(null);
			/*
			 * THE LAST RECEIPT GOES WITH THE ATTEMPT (UX round 2, U8). Arming a new
			 * confirm hides the previous refusal's sentence, so cancelling that attempt
			 * used to bring it back under the notice -- a sentence about the attempt
			 * before the one the user just withdrew. Cancel is an edit's equal here.
			 */
			setSecretRefusal(null);
			textareaRef.current?.focus();
		}, [textareaRef]);

		/*
		 * THE SENTENCE FOR A PRESS THAT DID NOT LAND, one per fact rather than one
		 * for all of them (agent review round 1, M1). "Nothing happened" was the
		 * defect: a lock, a refusal, an ask that changed under the confirm and a pane
		 * with no session are different situations and the user can act on each.
		 */
		const secretFillSentence = useCallback(
			(outcome: Exclude<SecretFillOutcome, "sent">): string => {
				switch (outcome) {
					case "locked":
						return t("ui.chat.composer.secret_fill_locked");
					case "stale":
						return t("ui.chat.composer.secret_fill_changed");
					case "multi":
						return t("ui.chat.composer.secret_fill_multi");
					case "refused":
						return t("ui.chat.composer.secret_fill_refused");
					case "unavailable":
						return t("ui.chat.composer.secret_fill_unavailable");
				}
			},
			[],
		);

		const fillSecretConfirm = useCallback(async () => {
			if (secretConfirm === null || secretAsk === null || secretFilling) return;
			/*
			 * A MULTI-SECRET ASK CANNOT BE FILLED (design round 1, D2): one value names
			 * no question, so the primary control is labelled for the act it performs
			 * and this branch opens the panel, keeps the draft and says so.
			 */
			if (!secretAsk.fillable) {
				setSecretConfirm(null);
				setSecretRefusal(t("ui.chat.composer.secret_fill_multi"));
				/*
				 * A PRESS, not a result (agent review round 2, M2-r2): the control is
				 * labelled "Open asks panel", and the panel is where the user must choose
				 * the field. It takes the keyboard in BOTH presentations, so this branch
				 * does not put the caret back in the box - doing so would be the second
				 * thing deciding focus, and under the sheet the box is about to be inert.
				 */
				secretAsk.onOpen();
				openTookKeyboard.current = true;
				return;
			}
			setSecretFilling(true);
			let outcome: SecretFillOutcome;
			try {
				outcome = await secretAsk.onFill(
					secretConfirm.value,
					secretConfirm.key,
				);
			} catch {
				/* A host that throws has still not posted the value; say so rather than
				 * leaving the confirm up with no explanation. */
				outcome = "unavailable";
			} finally {
				setSecretFilling(false);
			}
			setSecretConfirm(null);
			if (outcome === "sent") {
				/*
				 * THE VALUE LEAVES THE BOX AND THE PERSISTED DRAFT TOGETHER. Clearing
				 * only the box would leave the secret in `localStorage`, which is the
				 * same disclosure one reload later -- and the box is cleared only while
				 * it still holds the value that was filled, so text typed during the
				 * request is not thrown away.
				 *
				 * `setNewMessage` IS the hook's `handleChange`, so this retires the
				 * persisted draft in the same write a backspace takes.
				 */
				if (latestText.current.trim() === secretConfirm.draft) {
					setNewMessage("");
					if (conversationId) {
						const remaining = pruneOrphanedInlineReplies(
							"",
							repliesRef.current,
						);
						if (remaining !== repliesRef.current) {
							syncInlineReplies(conversationId, remaining);
						}
					}
				}
				textareaRef.current?.focus();
				return;
			}
			setSecretRefusal(secretFillSentence(outcome));
			/*
			 * THE PANEL IS WHERE THE ASK IS, so a refusal puts it on screen beside the
			 * sentence - including the owner's own refusal on the card. `focus: false`
			 * asks it not to take the caret; the ANSWER says whether it could keep that
			 * promise (agent review round 2, M2-r2). DOCKED this box gets the caret back
			 * (QA round 1, Q3) and the card's own refusal-recovery focus then moves it on
			 * to the masked field or Retry - the keyboard ends in the pane, which is
			 * where the next act is (agent review round 3, Q1: corrected; the composer's
			 * hand-back is real, it is just not the last write). Under the overlay sheet
			 * the box is inert and cannot hold it, so the sheet takes it instead of
			 * letting it fall to `<body>`. An `unavailable` pane has no session to open
			 * onto, so it is left closed and the box keeps the caret.
			 */
			const takesFocus =
				outcome === "unavailable" ? false : secretAsk.onOpen({ focus: false });
			openTookKeyboard.current = takesFocus;
			if (!takesFocus) textareaRef.current?.focus();
		}, [
			conversationId,
			secretAsk,
			secretConfirm,
			secretFilling,
			secretFillSentence,
			setNewMessage,
			syncInlineReplies,
			textareaRef,
		]);

		const sendSecretConfirm = useCallback(() => {
			setSecretConfirm(null);
			submitMessage();
			/*
			 * THE PRESSED CONTROL UNMOUNTS WITH THE CONFIRM, so focus would fall to
			 * <body> and the next keystroke go nowhere (UX round 1, U3; QA round 1,
			 * Q3). Cancel already did this; every other exit does too.
			 */
			textareaRef.current?.focus();
		}, [submitMessage, textareaRef]);
		/*
		 * THE TWO TERMS THAT REFUSE A SEND, AND THE SENTENCE THEY RAISE, IN ONE PLACE (UX
		 * round 7, U27).
		 *
		 * Three doors lead onto the same refusal - Enter, the form's own submit, and a press
		 * that lands on the disabled Send control - and each used to spell the pair out
		 * again. The copy on the POINTER path was the one that drifted: it inherited
		 * `holdCaretOnRefusedPress`, whose gate is `isInputDisabled`, so a press on a Send
		 * disabled for `noProvider || noModel` was refused SILENTLY and took the caret out of
		 * the box (measured: `composer.focused true -> false`, value kept, no notice) while
		 * Enter, in the very same state, raised the line and kept the caret. One term, read
		 * by the button's `disabled`, by both refusal doors and by the press handler, is what
		 * stops a fourth door from falling behind the other three.
		 *
		 * `isInputDisabled` IS DELIBERATELY NOT IN HERE, and neither is the empty box's own
		 * disabling term: this pair is "nothing can answer", while `isInputDisabled` is the
		 * box refusing input (whose press is suppressed and deliberately quiet), and a
		 * control disabled for its OWN reason keeps the browser's press behaviour - see the
		 * note on `holdCaretOnRefusedPress`.
		 */
		const sendRefused = noProvider || noModel;
		// The ordinary buffer stays pristine. Includes hydrated/restoring text
		// that may be in the store one render before it reaches the textarea.
		const storedInput = useConversationInputStore((s) =>
			conversationId
				? Boolean(
						s.inputByConversation[conversationId]?.currentInput ||
							s.inputByConversation[conversationId]?.pendingText,
					)
				: false,
		);
		const [finishingTake, setFinishingTake] = useState(false);
		const inlineDictating =
			isPreparing ||
			isRecording ||
			finishingTake ||
			isTranscribing ||
			audioBlob !== null ||
			sendRecordingPhase !== "idle";
		const inline = useInlineComposerReply({
			endpoint: inlineReplyRef,
			conversationId,
			textareaRef,
			available:
				!isInputDisabled &&
				!isHydrating &&
				!awaitingAnswer &&
				!secretAsk &&
				!secretConfirm &&
				aside === null &&
				!storedInput &&
				!newMessage &&
				!attachments.length &&
				!replies.length &&
				!isArmed(capture) &&
				!isTyping(capture) &&
				!payloadsRef.current.size &&
				!storedUnredactedChars,
			busy:
				sendBusy ||
				sendRefused ||
				draftModelUnresolved ||
				serverOffline ||
				composing,
			dictating: inlineDictating,
			send: onSendMessage,
			scrollToBottom,
		});
		const visibleText = inline.active ? inline.text : newMessage;
		const inlineSpeechBlocked = inline.review || inline.sending;
		const handleInlineKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
			if (
				event.key === "Escape" &&
				!event.nativeEvent.isComposing &&
				event.nativeEvent.keyCode !== 229 &&
				!isRecording &&
				!isPreparing
			) {
				event.preventDefault();
				event.stopPropagation();
				inline.cancel();
				return;
			}
			const key = sendKeyOf(
				event.nativeEvent,
				sendChordBindings(useUiPreferencesStore.getState().shortcutBindings),
			);
			if (!key) return;
			event.preventDefault();
			// While recording, Enter belongs to the existing insert-transcript handler.
			if (!inlineDictating) void inline.submit(key.delivery);
		};

		/*
		 * THE BLOCK THE LINE UNDER THE BOX STATES, before any press (D4). Wider than
		 * `sendRefused` by one term, `serverOffline`, which is stated but does not
		 * refuse - see the prop's note.
		 */
		/*
		 * U1: the conversation's chosen model is on a local runtime that is not
		 * the default, the replays' dead end (Ollama running, a model picked, Send
		 * refused). Read only while `noProvider` holds; the census is the one the
		 * chat already caches, so this adds no poll.
		 */
		const localSelection = useLocalSelection(quotaNoticeSelection, noProvider);
		const sendBlock = sendBlockFor({
			noProvider,
			noModel,
			serverOffline,
			localSelection: localSelection !== null,
		});
		/*
		 * "Choose a model" opens a MODEL PICKER (UX round 1, U3), not the connect
		 * dialog: the pane's own draft picker where the backend offers one, else the
		 * `/model` completion in an empty box. A box holding the user's text is not
		 * overwritten; the caller falls back to the connect dialog.
		 */
		const chooseModelFromComposer = useCallback((): boolean => {
			if (sessionStatus?.onOpenDraftPicker) {
				sessionStatus.onOpenDraftPicker("session.model");
				return true;
			}
			if (newMessage.trim() !== "") return false;
			const text = "/model ";
			pendingCaret.current = text.length;
			setNewMessage(text);
			setCaret(text.length);
			textareaRef.current?.focus();
			return true;
		}, [sessionStatus, newMessage, setNewMessage, textareaRef]);
		/**
		 * Refuse a send and say so, which is what the KEY already does (U27).
		 *
		 * One function rather than a `setNoProviderHint(true)` per door: the press and the
		 * key have to raise the same line for the same state, and the press is exactly where
		 * the two had drifted apart.
		 */
		const explainRefusedSend = useCallback(() => {
			setRefusedPresses((count) => count + 1);
		}, []);

		const handleSlashAction = useCallback(
			async (row: Extract<CompletionRow, { kind: "action" }>["row"]) => {
				const model = activeModelForDefault(row.model);
				if (
					isInputDisabled ||
					!shouldRunArgumentAction(row, true) ||
					row.id !== "model-default" ||
					!model
				)
					return;
				/*
				 * A session command cannot write machine configuration: the active owner
				 * may be remote. Use the same validated local settings path as the model
				 * picker's explicit action, and keep failures visible in the composer.
				 */
				slash.close();
				try {
					await writeModelDefaultSettings(model, (key, value) =>
						desktopResult({ op: "settings.edit", key, value }),
					);
					setNewMessage("");
					onSlashNote?.(
						t("ui.chat.composer_notes.default_saved", {
							model: `${model.provider}/${model.model_id}`,
						}),
					);
				} catch (error) {
					onSlashNote?.(
						t("ui.chat.composer_notes.default_not_saved", {
							reason:
								error instanceof Error
									? error.message
									: t("ui.chat.composer_notes.default_not_saved_fallback"),
						}),
					);
				}
			},
			[isInputDisabled, slash.close, setNewMessage, onSlashNote],
		);

		const handleSlashPick = useCallback(
			async (row: CompletionRow, disposition: { run: boolean }) => {
				if (row.kind === "action") {
					if (disposition.run) await handleSlashAction(row.row);
					return;
				}
				/*
				 * THE REFUSAL COVERS THE POPUP'S CLICK TOO (review round 1, MAJOR 2).
				 * A pick does not type into the box - it writes the completion into it
				 * and can RUN it (`applyPlan`), which is a mutation of a composer the app
				 * has just told the user takes nothing. `readOnly` cannot close this path:
				 * the popup is a sibling of the textarea, not a keystroke in it.
				 */
				if (isInputDisabled) return;
				/*
				 * A TAG PICK IS A MUTATION, NOT A COMPLETION.
				 *
				 * The tag list runs on pick (`inline.runs`), but its rows must never go
				 * through `completionFor`/`applyPlan`: that path writes the value into the
				 * box, clears or splices the command, and asks the dispatcher to run
				 * `/tag <name>` — while what the user asked for is one assignment toggle
				 * with the draft, the caret and the open list all preserved so more tags
				 * can follow. The write is the merged hook's (`actOnTagRow`), so rollback,
				 * the 8/32 caps and the revision each write carries keep their one owner.
				 *
				 * `disposition.run` is the SAME gate the router applied: Tab and an
				 * ambiguous Enter still complete the name and mutate nothing.
				 */
				if (
					row.kind === "argument" &&
					slash.inline?.source === "session-tags" &&
					disposition.run
				) {
					await slash.actOnTagRow(row.row);
					return;
				}
				// Click and unambiguous Enter share the footer's effective registry
				// disposition. Tab and ambiguous keys still complete instead of running.
				const shouldRun =
					disposition.run &&
					(row.kind === "command"
						? pointerPickRuns(
								row.command.destination,
								slash.effectiveEntry(row.command.destination),
							)
						: (slash.inline?.runs ?? false)) &&
					Boolean(onSlashCommand);
				if (
					shouldRun &&
					row.kind === "command" &&
					row.command.destination === "session.rename"
				) {
					const word = slashContext(newMessage, caret, slash.commandNames);
					if (!word) return;
					// The row accepts the bare word, not an argument from any prose on
					// the same line. Planning from a completed buffer would take that
					// whole line as the title and bypass the manual form.
					await runRename(
						{ name: row.label, args: "" },
						{ text: newMessage, caret },
						replaceSpan(newMessage, word.start, word.end, ""),
					);
					return;
				}
				if (
					shouldRun &&
					row.kind === "argument" &&
					slash.inline?.source === "title-refresh" &&
					slash.argumentCommand
				) {
					const flag = slashArgumentContext(
						newMessage,
						slash.argumentWords,
						caret,
						slash.commandNames,
					);
					if (!flag) return;
					await runRename(
						{ name: slash.argumentCommand, args: row.row.value },
						{ text: newMessage, caret },
						replaceSpan(newMessage, flag.tokenStart, flag.end, ""),
					);
					return;
				}
				const completion = completionFor(
					newMessage,
					caret,
					row,
					slash.commandNames,
					slash.argumentWords,
					slash.inline?.nameThenMessage ?? false,
				);
				if (!completion) return;
				slash.close();
				/*
				 * THE DRAFT IDENTITY PICK (issue #780): on a pane with no session, a
				 * pick of a team/agent row does not complete the word for a command
				 * the next Enter would refuse — it STAGES the draft's identity with
				 * the row's own value, the same act as the sidebar's "New chat with
				 * <team>".
				 *
				 * `disposition.run` is the same gate every other pick's run path
				 * reads: Tab is the completion key (it "never runs"), so a Tab keeps
				 * the old meaning — write the word, change nothing else — and only
				 * the Enter/click gestures stage. The prose that survives the gesture
				 * is the token spliced out with the SAME tokenizer the planner reads
				 * (`slashTokenSpan`/`replaceSpan`, on the draft as typed), so a
				 * sentence the command sat in moves with the user instead of the
				 * command word becoming their first message.
				 *
				 * The route is walked off the INLINE SOURCE's registry row
				 * (`draftStageForSource`), never a command name written here: a row's
				 * `draftIdentity` opt-in is the one statement of which lists can be
				 * answered without a session.
				 *
				 * AND A HOST WITH NO DISPATCHER STAYS INERT (review round 1, M1). The
				 * config box (`agents/config-run/config-composer.tsx`) mounts this
				 * composer with no `onSlashCommand` — its own comment: the command
				 * write paths stay closed — and "no session" is also true there, so
				 * `!paneHasSession` alone let its pick restage a CHAT draft from a
				 * page that writes nothing. Before this branch existed those picks
				 * were inert through `shouldRun`'s own dispatcher term; these rows
				 * are `runs: false`, so `shouldRun` can never pass for them and this
				 * branch — which must therefore sit BEFORE it — carries the term
				 * itself. Staging is a dispatch-shaped write: it belongs to hosts
				 * that can run commands.
				 */
				if (
					disposition.run &&
					row.kind === "argument" &&
					!paneHasSession &&
					Boolean(onSlashCommand)
				) {
					const stage = draftStageForSource(slash.inline?.source);
					if (stage) {
						const span = slashTokenSpan(newMessage, caret, slash.commandNames);
						const carry = span
							? pyTrim(replaceSpan(newMessage, span.start, span.end, "").text)
							: "";
						useCanonicalSessionsStore
							.getState()
							.restageDraft({ kind: stage, name: row.row.value }, carry);
						return;
					}
				}
				/*
				 * The pick's OWN record, taken here rather than beside the run: Tab
				 * completes the word without running it and Enter/click runs it, and BOTH
				 * are this box writing the token — which is the fact the planner needs,
				 * because a buffer's text cannot say whether a token was picked or typed.
				 * A pick of any other row clears it, since that write is not this token.
				 *
				 * The module's own discipline for this global regex: a fresh `lastIndex`
				 * before every read, because `test`/`exec` carry the previous match's
				 * position and two identical unreset calls answer `"/credential"` then
				 * `null` (review round 10, MINOR-2).
				 */
				CREDENTIAL_TOKEN.lastIndex = 0;
				const pickedRun = CREDENTIAL_TOKEN.exec(completion.text);
				pickedToken.current = pickedRun ? pickedRun[0].trim() : null;
				/*
				 * ARMED, when the pick named an armed-only command's own row on the key that
				 * ACTS — the one gesture that arms it, and the reason Enter needs no
				 * inference. The pick hoists the command to the front and STAGES the line, so
				 * the box shows exactly what the next Enter will run: the goal set and the
				 * text sent.
				 *
				 * `disposition.run` is the gate, and it is #221's own rule read back: the
				 * keyboard hands it `true` only for an unambiguous ENTER, and a pointer click
				 * passes it directly; Tab — the completion key, which "never runs" — hands it
				 * `false` and therefore never arms. That keeps this row's two meanings exactly
				 * as they read: Tab completes the word, Enter stages the line. (It is also the
				 * gate `tab-no-arm` photographs and the reason this line survived a merge
				 * that rewrote the composer around it.)
				 *
				 * The route is the ROW's (`pickArmsCommand`) and the line is the DRAFT's
				 * (`planSlashArming`), both read off the vocabulary the registry derives,
				 * so no command name and no destination is written into this path.
				 *
				 * `none` means there was nothing to arm — a bare `/goal` pick, where the
				 * completion below is the same write it has always been and the bare form
				 * still opens the goal read on the next Enter.
				 */
				// The `row.kind` test is the same rule `pickArmsCommand` applies, stated
				// here so the destination below is reachable without a cast.
				if (
					row.kind === "command" &&
					disposition.run &&
					pickArmsCommand(row, slash.armedOnlyCommands)
				) {
					const armed = planSlashArming({
						draft: completion.text,
						caret: completion.caret,
						commandNames: slash.commandNames,
						armedOnlyCommands: slash.armedOnlyCommands,
					});
					if (armed.kind === "armed") {
						/*
						 * The RECEIPT, and the one thing it may not guess at: the dispatcher
						 * refuses a destination that addresses no conversation, and the staged
						 * line goes with the refusal, so on a draft pane the note says what the
						 * pane can actually do instead of promising an action that will not run
						 * (UX U5 / design D5). `stagedNote` owns the sentence, keyed by the
						 * destination the row carries, so a second armed destination cannot
						 * inherit a false one.
						 *
						 * The pane's state is folded in through `destinationNeedsSession`
						 * rather than passed raw: a MACHINE panel (`/info`, `/usage`,
						 * `/analytics`) runs on a sessionless pane, so for those the clause is
						 * never printed whatever the pane's state — and with the raw bit the
						 * composer would promise a refusal the dispatcher no longer gives.
						 */
						stage(
							armed.text,
							armed.caret,
							stagedNote(
								armed.text.trim(),
								row.command.destination,
								destinationNeedsSession(row.command.destination)
									? paneHasSession
									: true,
							),
						);
						return;
					}
				}
				/*
				 * THE SECOND ARMING DOOR (§1), and it has to be a SYNC rather than a plain
				 * write. Accepting `/credential` from the list inserts `/credential `, and
				 * that trailing space opens the capture — "the TUI gets this from
				 * `_apply_command`, so a hand-typed space and a picker-accepted space are
				 * one rule". Writing the text alone left the capture idle, so the paste
				 * that follows fell past the armed gate and landed VERBATIM in the
				 * document, the draft, the transcript and the prompt — the exact failure
				 * this feature exists to close, on the one route a user actually
				 * discovers, with nothing on screen to contradict it (code review round
				 * 1, MAJOR 2).
				 *
				 * `"completion"` is the origin that carries the arming power for it, and
				 * the module is where the two are one rule: a completion that is not the
				 * token's trailing space answers `IDLE` (or drops a live arm), a
				 * completion that is opens the span, and `/credential <key>` reached this
				 * way is masked rather than run. The stamp this write leaves is what the
				 * whole-buffer teardown reads: the capture performed this write, so it is
				 * not an arrival and the arm survives it.
				 */
				applyCapture({
					capture: syncCapture(
						captureRef.current,
						completion.text,
						completion.caret,
						"completion",
					),
					buffer: completion.text,
					caret: completion.caret,
				});
				if (!shouldRun) return;
				// Run through the SAME plan a submit takes, so a command picked
				// mid-draft splices out and leaves the prose, and a whole-draft
				// command reports its outcome exactly as typing it would.
				/*
				 * The PICK's gesture, stated: the row was chosen out of the popup, so the
				 * word is a command wherever it sits. Without this a click on `/loop` in
				 * the middle of a sentence completed the word and then did nothing —
				 * the planner read the draft as prose — while the footer promised the
				 * line would be staged (`Click stages /loop.`).
				 */
				const plan = planFor(completion.text, completion.caret, "pick");
				if (plan.kind === "send") return;
				/*
				 * Record the token the picker just wrote, so a LATER Enter still knows
				 * this word was picked rather than typed even if an edit has moved it:
				 * a pick is a command wherever it sits (the operator's own rule), and the
				 * buffer's text cannot say which gesture put the token there.
				 */
				// The picker already wrote completion.text (including its space).
				// Preserve the original draft for refusal, but consume only that write.
				await applyPlan(plan, newMessage, caret, completion.text);
			},
			[
				newMessage,
				caret,
				slash,
				applyCapture,
				onSlashCommand,
				planFor,
				applyPlan,
				runRename,
				stage,
				// The staged note's promise is conditioned on whether this pane can run
				// anything yet (UX U5), so the callback reads the dispatcher's own answer
				// with the rest.
				paneHasSession,
				// The refusal (review round 1, MAJOR 2): the guard at the top of this
				// callback closes the popup's click on a box that takes nothing, and a
				// dependency array is what keeps that guard reading the CURRENT state
				// rather than the state of the render that first built the callback.
				isInputDisabled,
				handleSlashAction,
			],
		);
		/*
		 * The AMBIGUOUS Enter's half of the pick path: grow the typed command word
		 * to the matches' common prefix and leave the popup open.
		 *
		 * A second entry point rather than a flag on `handleSlashPick`, because the
		 * two are genuinely different gestures: a pick APPLIES a row, closes the
		 * list and may run a command, while this one writes part of the word, keeps
		 * the list up and never acts on a row. Sharing one callback would mean a
		 * disposition that means "do not act" (`_extend_to_common_prefix`,
		 * `editor.py:8326-8345`).
		 *
		 * The caret is placed at the new END OF THE WORD rather than at the end of
		 * the draft, so a user narrowing a command in front of a written message
		 * keeps typing where they were.
		 */
		const handleSlashExtend = useCallback(
			(prefix: string) => {
				const extension = extensionFor(
					newMessage,
					caret,
					prefix,
					slash.commandNames,
				);
				if (!extension) return;
				pendingCaret.current = extension.caret;
				setNewMessage(extension.text);
				setCaret(extension.caret);
			},
			[newMessage, caret, slash.commandNames, setNewMessage],
		);
		/*
		 * ACCEPTING A ROW, and the ONE divergence from what the harness's own picker
		 * writes. The token's text is `atReference`: the directory part survives (the
		 * row's path already carries it), a name containing a space is quoted around
		 * the whole path, a directory keeps its trailing `/` so the token stays open
		 * and the list drills in — and a FILE takes a trailing space, which the
		 * harness's own picker does not add.
		 *
		 * The space is what closes the list, and `at_token` is why: a token ends at
		 * whitespace, so with the caret still at the token's last cell the token is
		 * ACTIVE and the list would stay up over the sentence the user is now writing.
		 * It is OUTSIDE the token, so the block the harness builds carries exactly the
		 * `typed="@src/app.py"` it would carry without it — the same expansion, not a
		 * second rule.
		 *
		 * THE SPAN THIS REPLACES INCLUDES ONE FOLLOWING SEPARATOR WHEN THERE IS ONE,
		 * because the replacement brings its own space and keeping both would leave the
		 * user's sentence with a doubled gap. That is `replaceSpan`'s own absorbing
		 * rule, applied where this write needs it: the helper absorbs only when the
		 * token opened the buffer, which is the case it was written for — SO THIS ONE
		 * DEFERS TO IT THERE (review round 1, N4). Claiming the separator here as well
		 * meant the start-of-draft case absorbed two, and `@a.py  fix` came back with
		 * one of the user's own spaces gone.
		 *
		 * AND THE CARET GOES INSIDE THE CLOSING QUOTE for a spaced directory. The
		 * unspaced form `@src/` carries the caret after its own slash, which is inside
		 * the token, so the list stays open and the next segment drills in. The quoted
		 * form ends at the closing quote (`tokenEnd`), so the identical caret position
		 * left the token CLOSED: the directory resolved, the picker shut, and the rest
		 * of the name went out as prose beside a reference to the folder — accepted a
		 * row, typed the next segment, silently referenced the wrong thing (review
		 * round 1, M5). Placing the caret before the quote makes the two forms agree on
		 * the only thing that matters here: the caret is inside the token.
		 */
		const handleAtPick = useCallback(
			(row: AtRow) => {
				/*
				 * THE REFUSAL COVERS THIS POPUP'S CLICK TOO, which is `handleSlashPick`'s
				 * rule (review round 1, MAJOR 2) applied to the second sibling popup
				 * rather than a second rule invented here. A pick does not type into the
				 * box - it WRITES a reference into it - and this list is a child of the
				 * anchoring wrapper beside the textarea rather than a keystroke in it, so
				 * `readOnly` cannot close the path: the row's own `onClick` is the way in.
				 * The KEYBOARD half is already closed one level up, where
				 * `handleComposerKeyDown` returns before `handleAtKeyDown` while the
				 * composer refuses; the mouse half is this guard.
				 *
				 * A refusal can arrive while a list is open (`isBusy` turns true when a
				 * send settles into a job), so this is a state the composer reaches with
				 * the picker up rather than a hypothetical one.
				 */
				if (isInputDisabled) return;
				const token = atPickerToken(newMessage, caret);
				if (!token) return;
				const write = atReference(row);
				const following = newMessage.slice(token.end, token.end + 1);
				// `replaceSpan` absorbs one separator of its own when the token opened the
				// buffer, so this side must not claim that one a second time.
				const absorb =
					token.start > 0 && (following === " " || following === "\n") ? 1 : 0;
				const spliced = replaceSpan(
					newMessage,
					token.start,
					token.end + absorb,
					write,
				);
				// `atReference` writes the quoted, CLOSED form for a name with a space;
				// the caret belongs in front of that quote for the reason above.
				const caretAfter = write.endsWith('"')
					? spliced.caret - 1
					: spliced.caret;
				pendingCaret.current = caretAfter;
				setNewMessage(spliced.text);
				setCaret(caretAfter);
				// The ring the next `@` ranks against is written from HERE, where a pick
				// actually happened, rather than from the row's render: ranking reads the
				// ring, and a write during render would re-enter its own derivation.
				at.remember(row.path);
				at.close();
			},
			[newMessage, caret, at, setNewMessage, isInputDisabled],
		);

		/*
		 * THE `$skill` ACCEPT (issue #664) — the one gesture whose whole output is a
		 * STAGED DRAFT. Accepting a row replaces the token's OWN SPAN with `$name `
		 * (the pure `skillCompletionFor`, the TUI's own `_skill_span_replacement`
		 * arithmetic) and stops there: nothing outside the token moves, and neither
		 * Tab nor Enter ever submits for a skill row, because a completed `$skill `
		 * is the opening of a prompt the user is still writing. What the NEXT Enter
		 * sends is the expanded payload, built in `onSubmit` to match `invoke.py`
		 * character-for-character.
		 *
		 * The refusal covers this popup's click too — the same MAJOR-2 rule the two
		 * sibling popups carry. `readOnly` cannot close this path here either,
		 * because the list is a sibling of the textarea rather than a keystroke in
		 * it.
		 */
		const handleSkillPick = useCallback(
			(row: SkillCatalogRow) => {
				if (isInputDisabled) return;
				if (!skills.token) return;
				const completion = skillCompletionFor(
					newMessage,
					skills.token,
					row.name,
				);
				skills.close();
				pendingCaret.current = completion.caret;
				setNewMessage(completion.text);
				setCaret(completion.caret);
			},
			[newMessage, skills, setNewMessage, isInputDisabled],
		);

		/**
		 * The undo a LOCKED run owes the user (UX round 1, U3), in front of the platform's.
		 *
		 * `lockedRun` holds the draft the run consumed and the box it left; this restores
		 * it while the box still holds exactly what the run left there. Both modifiers are
		 * accepted because the handler cannot know which one the platform's undo uses, and
		 * the note tells the user only its own spelling (`lockedRunUndoCap`).
		 *
		 * A `false` here is not a refusal: it hands the keystroke on, and the textarea's
		 * native undo does exactly what it did before this feature existed.
		 */
		const handleLockedRunUndo = useCallback(
			(event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
				const record = lockedRun.current;
				if (record === null) return false;
				if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey)
					return false;
				if (event.key.toLowerCase() !== "z") return false;
				// The record is retired by an edit, a send or a conversation change, never by
				// comparing the box with what the run left there (code review round 2, MINOR 1).
				lockedRun.current = null;
				pendingCaret.current = record.caret;
				/*
				 * AND THE SENTENCE THAT DESCRIBES THE STATE IT RESTORES. Where the run took
				 * characters, `record.text` is those characters — the operator's own — so the box
				 * is holding a credential in plain text: the state §5's Escape produced until
				 * 2026-10-22, and the one state this app says must never be silent (design round 2,
				 * D2). `plain` is that run's count, so the announcement fires wherever the restore
				 * is REAL rather than wherever a live mask was unredacted — a live mask never
				 * reaches this record at all (it answers Enter by minting), so keying it on that
				 * made this a dead line whose absence nothing could see (review round 3, MAJOR 1).
				 * The notice's own word comes from the planner, asked of the RESTORED draft at the
				 * render site, so the sentence and the next Enter cannot disagree: that press
				 * really does take the restored characters as the command's argument.
				 *
				 * THE ANNOUNCEMENT GOES IN BEFORE THE TEXT, and that order is load-bearing rather
				 * than tidy: `setNewMessage` is what PERSISTS the draft (the store's own writer
				 * asks `disclosureOver` for the buffer it is about to write), so an undo that
				 * wrote the characters first and the disclosure second would persist a plaintext
				 * secret with `unredactedChars: 0`, silently — measured exactly that way: the
				 * sentence right on screen, `0` in the store. The Escape path clears its disclosure
				 * before its own persist for the same reason, and there is ONE such pair here.
				 */
				if (record.plain > 0)
					setDisclosure({ chars: record.plain, over: record.text });
				setNewMessage(record.text);
				setCaret(record.caret);
				return true;
			},
			[setDisclosure, setNewMessage],
		);

		/**
		 * Undo / Redo for programmatic quote mutations (insertion, atomic chip
		 * removal, drag-move, cut/paste). Fires only when the top stack entry
		 * matches the live buffer so intervening user typing keeps native undo.
		 */
		const handleQuoteUndoRedo = useCallback(
			(event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
				if (!(event.metaKey || event.ctrlKey) || event.altKey) return false;
				const key = event.key.toLowerCase();
				const isUndo = !event.shiftKey && key === "z";
				const isRedo =
					(event.shiftKey && key === "z") ||
					(!IS_MAC && !event.shiftKey && key === "y");
				if (!isUndo && !isRedo) return false;

				if (isUndo) {
					const stack = quoteUndoStackRef.current;
					const top = stack[stack.length - 1];
					if (!top || top.after !== newMessage) return false;
					stack.pop();
					quoteRedoStackRef.current.push(top);
					if (conversationId) {
						rememberQuoteGraveyard(conversationId, repliesRef.current);
					}
					commitQuoteBufferChange({
						prevBuffer: newMessage,
						nextBuffer: top.before,
						nextReplies: top.beforeReplies,
						nextCaret: top.beforeCaret,
					});
					return true;
				}

				const redoStack = quoteRedoStackRef.current;
				const top = redoStack[redoStack.length - 1];
				if (!top || top.before !== newMessage) return false;
				redoStack.pop();
				quoteUndoStackRef.current.push(top);
				if (conversationId) {
					rememberQuoteGraveyard(conversationId, top.afterReplies);
				}
				commitQuoteBufferChange({
					prevBuffer: newMessage,
					nextBuffer: top.after,
					nextReplies: top.afterReplies,
					nextCaret: top.afterCaret,
				});
				return true;
			},
			[commitQuoteBufferChange, conversationId, newMessage],
		);

		// biome-ignore lint/correctness/useExhaustiveDependencies: `textareaRef.current` is read at event time, not at render time - the caret position only has meaning for the keypress being handled, so listing the ref's current value as a dependency would rebuild this handler on every caret move while still reading the same live node.
		const handleComposerKeyDown = useCallback(
			(event: KeyboardEvent<HTMLTextAreaElement>) => {
				// Confirming a paid draft returns focus here. A held confirmation
				// key is not another user gesture to send the unfinished prompt.
				if (paidDraft && event.repeat && event.key === "Enter") {
					event.preventDefault();
					return;
				}
				/*
				 * THE REFUSAL COMES FIRST, because `readOnly` is not `disabled`: this
				 * handler still RUNS while the composer refuses input (the attribute
				 * suppresses the edit, not the keydown), so without this guard the
				 * Enter branch below would submit from a box the app has just told the
				 * user refuses input - and on the `unavailable` arm it would submit a
				 * message for a conversation this machine does not have.
				 *
				 * THE OTHER PATHS ARE GUARDED, EACH WHERE IT CAN BE (review round 1,
				 * MAJOR 2; design round 1, D3; UX round 1, U2). This comment used to claim
				 * the Send control carried the same predicate; it did not - its predicate
				 * was `isLoading || (!trim && !attachments)`, `handleSubmit` had no guard,
				 * and a press therefore submitted for a conversation this machine does not
				 * have and cleared the reader's sentence (measured, all twelve head pick
				 * runs). So the refusal is carried by every path that TYPES INTO or SUBMITS
				 * this composer, and the band says one story: the Send control's own
				 * predicate (it is `disabled` while the box refuses), `handleSubmit` (the
				 * form's submit, whatever focused it), the slash popup's pick, the
				 * dictation button and its manager gate, and `handlePaste` - which
				 * `readOnly` newly made reachable, because a read-only textarea is still a
				 * paste target. The chips and the attach button carried it already.
				 *
				 * THREE WRITERS LIE OUTSIDE THAT CLAIM ON PURPOSE (review round 2, MINOR 3),
				 * because a sentence wider than the code is the one thing this comment has
				 * already cost a round: the composer alert's Restore (`setNewMessage(
				 * composerAlert.restore ?? "")`) and Discard (`setNewMessage("")`), and the
				 * store-to-box adoption effect. The claim above is about the paths a user
				 * TYPE or SUBMIT gesture reaches while the box refuses: none of these three
				 * is such a gesture and none of them submits. Two are the reader's own
				 * explicit intent over the words this state is deliberately HOLDING -
				 * refusals that swallow them would destroy the very text the refusal exists
				 * to keep - and the third is the draft-identity family this change excludes
				 * by design (the deferred C5). Guarding them would need that design decided,
				 * not a term added here, so they are named rather than covered.
				 */
				if (isInputDisabled) return;
				/*
				 * A LIVE CAPTURE OWNS THE KEYS FIRST (§3), ahead of the slash handler and
				 * ahead of the submit: while the mask is up the safe default is that no
				 * other handler sees the key at all. The TUI routes it the same way.
				 */
				if (handleCredentialKeyDown(event)) {
					event.preventDefault();
					return;
				}
				/*
				 * ESCAPE IN THE BOX CANCELS AN OPEN SECRET CONFIRM (UX round 1, N1).
				 * The confirm's own container handles Escape while focus is in it, but
				 * the caret is in the box on three of the paths that leave it there
				 * (an edit retired the confirm and re-armed it, a refusal put focus
				 * back, or the user tabbed out and back), and there Escape reached the
				 * window's interrupt rung with a question still on screen. Cancelling
				 * is the safe reading of the key in that state, and it is the same act
				 * the Cancel control performs, focus included.
				 */
				if (event.key === "Escape" && secretConfirm !== null) {
					/*
					 * CLAIMED, NOT ACTED ON, WHILE THE PUT IS IN FLIGHT (agent review round
					 * 2, m-B): the value is already posting and the outcome is what decides
					 * the confirm, so a cancel here would say one thing while the request
					 * did another. The claim also keeps the key from the interrupt ladder.
					 */
					event.preventDefault();
					if (secretFilling) return;
					cancelSecretConfirm();
					return;
				}
				/*
				 * THEN THE CLEAR'S UNDO (`handleClearedUndo`), which shares the key with the
				 * locked run's below it and is asked first: see its own comment for why the
				 * newer edit goes first and why the two are not an exclusion. It ignores the
				 * keystroke when no clear is pending, which is what hands it on.
				 */
				if (handleClearedUndo(event)) {
					event.preventDefault();
					return;
				}
				/*
				 * Then the locked run's undo, which is this composer's own key: the box the
				 * user is looking at was written by a component, so the native undo has no
				 * entry that restores it (UX round 1, U3 — measured: `Command+Z` left the box
				 * at the survivor). Its key is this one and no other, so it neither takes nor
				 * needs an order against the mentions list above; it sits here because it must
				 * run before the Enter branch below.
				 */
				if (handleLockedRunUndo(event)) {
					event.preventDefault();
					return;
				}
				if (handleQuoteUndoRedo(event)) {
					event.preventDefault();
					return;
				}
				/*
				 * THE FILE LIST COMES BEFORE THE SLASH LIST, and it is a render-order fact
				 * rather than a rule about grammars.
				 *
				 * The two grammars CAN both claim one caret: `/team @foo` puts the caret in
				 * the command's argument (`caretPhase` says so, because the word opened the
				 * draft) and opens an `@` token at the same time, because the space before
				 * the `@` is exactly the boundary `isBoundary` asks for. Both popups then
				 * anchor to the same 4px strip. The design direction forbids inventing a
				 * tiebreak — a hand-written rule is a rule that can disagree with the
				 * grammar — so this does not add one: the same ordering is applied in RENDER
				 * (the `@` popup is mounted after the slash popup, so it is the one on top)
				 * and here, which is the only property that matters. Whichever list a user
				 * can SEE is the one whose keys they get.
				 */
				if (handleAtKeyDown(event, at, handleAtPick)) {
					event.preventDefault();
					return;
				}
				if (
					handleSlashKeyDown(event, slash, handleSlashPick, handleSlashExtend)
				) {
					event.preventDefault();
					return;
				}
				/*
				 * THEN THE `$` LIST. It sits after the slash list because the two stand
				 * down for each other by construction (a live slash context suppresses
				 * the `$` token, `skill-token.ts`), so the order between them is not a
				 * second rule — it is kept beside its siblings for the same reason the
				 * `@` list is: whichever list a user can SEE is the one whose keys they
				 * get.
				 */
				if (handleSkillKeyDown(event, skills, handleSkillPick)) {
					event.preventDefault();
					return;
				}
				/*
				 * THE ASIDE'S TWO KEYS, after the two lists and before the submit.
				 *
				 * The lists run first because their Escape closes THEM: a popup the user is
				 * looking at owns its own exit before the surface behind it does, which is
				 * the same precedence `use-interrupt-on-escape.ts` records one rung up (a
				 * press the composer claims with `preventDefault` cannot also stop the
				 * turn — that is why both branches here prevent it).
				 *
				 * ESC CLOSES THE ASIDE and routing returns to the conversation at once,
				 * because the routing IS this attachment: the composer's `send` asks the
				 * store where a submitted draft goes, so with the attachment gone the next
				 * Enter goes to the thread. The panel's own close control makes the same
				 * call through the same function.
				 */
				if (aside !== null && event.key === "Escape") {
					event.preventDefault();
					closeAside(asideSessionId ?? "");
					return;
				}
				if (aside !== null && asideAdoptChord(event)) {
					/*
					 * Readiness is asked AT PRESS TIME rather than subscribed, and that is the
					 * same decision as the `aside` subscription above: every `aside_delta`
					 * rewrites a stream entry, and this composer must not repaint per chunk of
					 * an answer it does not itself paint. An unfit press falls through — the
					 * chord does nothing rather than being consumed — and the panel is already
					 * saying why the control is not live.
					 */
					const lastTurn = aside.turns.at(-1);
					const stream = lastTurn
						? useAsideStore.getState().streams[lastTurn.asideId]
						: undefined;
					if (
						!lastTurn ||
						aside.queued !== undefined ||
						!asideAdoptReady(stream, asideStreaming, asideAdoptQueue)
					)
						return;
					event.preventDefault();
					/*
					 * THE FIRST PRESS ASKS, THE SECOND ADOPTS (UX round 2, U16). `⌘+F` is Find
					 * everywhere else and adopting cannot be taken back, so a press from habit
					 * must not be the one that commits an off-the-record exchange to the
					 * model's context. The confirm goes on the panel's notice line - the
					 * surface already reserved for what the panel has to say about adopting -
					 * so it is one interaction and no new surface. `asideAdoptConfirm` records
					 * why the pointer control is not gated the same way.
					 */
					const sessionForAside = asideSessionId ?? "";
					const now = Date.now();
					const step = asideAdoptChordStep(
						adoptArmedTurn.current,
						lastTurn.asideId,
						now,
					);
					if (step === "arm") {
						adoptArmedTurn.current = { turnId: lastTurn.asideId, at: now };
						useAsideStore
							.getState()
							.setAsideNotice(sessionForAside, asideAdoptConfirm(IS_MAC));
						return;
					}
					/*
					 * A press inside the floor is neither a decision nor an instruction (U17): the
					 * arm and its confirm stay where the first press put them, so the gesture is
					 * still armed for the press that follows a read.
					 */
					if (step === "ignore") return;
					adoptArmedTurn.current = null;
					void adoptAside(sessionForAside).catch(() => {
						// The refusal is stated on the panel (`adoptAside` writes it there); this
						// call site has nothing to add to it.
					});
					return;
				}
				if (
					!event.nativeEvent.isComposing &&
					quoteSpans.length > 0 &&
					(event.key === "ArrowLeft" || event.key === "ArrowRight") &&
					!event.metaKey &&
					!event.ctrlKey &&
					!event.altKey
				) {
					const field = textareaRef.current;
					const selStart = field?.selectionStart ?? caret;
					const selEnd = field?.selectionEnd ?? caret;
					if (event.shiftKey) {
						const selDir = (field?.selectionDirection ??
							"none") as SelectionDirection;
						const nextSel = quoteShiftArrowTarget(
							quoteSpans,
							selStart,
							selEnd,
							selDir,
							event.key,
						);
						if (nextSel !== null) {
							event.preventDefault();
							field?.setSelectionRange(
								nextSel.start,
								nextSel.end,
								nextSel.direction,
							);
							const focusAt =
								nextSel.direction === "backward" ? nextSel.start : nextSel.end;
							setCaret(focusAt);
							setFieldSelection({ start: nextSel.start, end: nextSel.end });
							lastSelectionRef.current = {
								touched: true,
								start: nextSel.start,
								end: nextSel.end,
							};
							return;
						}
					} else {
						const target = quoteArrowTarget(
							quoteSpans,
							selStart,
							selEnd,
							event.key,
						);
						if (target !== null) {
							event.preventDefault();
							field?.setSelectionRange(target, target);
							setCaret(target);
							setFieldSelection({ start: target, end: target });
							lastSelectionRef.current = {
								touched: true,
								start: target,
								end: target,
							};
							return;
						}
					}
				}
				if (
					!event.nativeEvent.isComposing &&
					quoteSpans.length > 0 &&
					(event.key === "Backspace" || event.key === "Delete") &&
					!event.metaKey &&
					!event.shiftKey
				) {
					const field = textareaRef.current;
					const selStart = field?.selectionStart ?? caret;
					const selEnd = field?.selectionEnd ?? caret;
					const delSpan = quoteDeleteSpan(
						quoteSpans,
						selStart,
						selEnd,
						event.key,
					);
					if (delSpan !== null) {
						event.preventDefault();
						if (conversationId) {
							rememberQuoteGraveyard(conversationId, replies);
						}
						const { nextBuffer, nextCaret } = removeQuoteSpan(
							newMessage,
							delSpan,
						);
						const nextReplies = pruneOrphanedInlineReplies(nextBuffer, replies);
						pushQuoteUndo({
							before: newMessage,
							after: nextBuffer,
							beforeReplies: [...replies],
							afterReplies: nextReplies,
							beforeCaret: selStart,
							afterCaret: nextCaret,
						});
						commitQuoteBufferChange({
							prevBuffer: newMessage,
							nextBuffer,
							nextReplies,
							nextCaret,
							syncReplies: nextReplies !== replies,
						});
						return;
					}
				}
				/*
				 * THE ATOMIC DELETE, after the two lists and before the submit: a Backspace at
				 * a chip's right edge (or a Delete at its left) takes the whole token in one
				 * keystroke and one undo step, through the same `replaceSpan` the inline slash
				 * gesture uses. It is the ONE promise the chip makes that is not a drawing,
				 * and it stops where the chip stops: only a RESOLVED token is a chip, so a
				 * hand-typed path that names nothing deletes one character at a time like any
				 * other prose, and a caret on the separator after a token deletes the
				 * separator — neither gesture removes anything the user cannot see.
				 */
				if (event.key === "Backspace" || event.key === "Delete") {
					const span = atDeleteSpan(
						caret,
						event.key === "Backspace" ? "back" : "forward",
						atMentions.spans,
						atMentions.resolved,
					);
					if (span && !event.nativeEvent.isComposing) {
						const spliced = replaceSpan(newMessage, span.start, span.end, "");
						pendingCaret.current = spliced.caret;
						setCaret(spliced.caret);
						setNewMessage(spliced.text);
						event.preventDefault();
						return;
					}
				}
				// Forward Tab leaves the conversation for the sidebar; while a
				// question is waiting and the user is DONE with the box, the option
				// group is the thing they were just shown and is one press away in
				// this direction. The rule for "done with the box" is
				// `shouldTabIntoAnswerOptions` — unmodified Tab, content in the
				// composer, caret at the end, a live option to land on. Every other
				// Tab, and every Tab with an empty box or a caret mid-draft, keeps
				// its native meaning (UX round 2, U7; code review round 2, F2).
				const textarea = textareaRef.current;
				/*
				 * AND THE OPTION GROUP'S QUERY RUNS ONLY FOR THE KEY THAT CAN REACH IT (bug
				 * 1's reading of this handler). Every keydown in the box used to build a
				 * selector and walk the document to answer a question only Tab can act on
				 * (`shouldTabIntoAnswerOptions` is Tab's alone), including the keydown that
				 * submits - which is the press this change is about.
				 */
				const target = event.key === "Tab" ? firstLiveAnswerOption() : null;
				if (
					target &&
					shouldTabIntoAnswerOptions(
						event,
						{
							value: newMessage,
							selectionStart: textarea?.selectionStart ?? null,
							selectionEnd: textarea?.selectionEnd ?? null,
						},
						true,
					)
				) {
					target.focus();
					event.preventDefault();
					return;
				}
				/*
				 * Enter is the submit key, and the planner is the only thing that decides
				 * what this draft submits: a command typed into a sentence is spliced out
				 * and run, a whole-draft command is run here too, and a free-text command
				 * is reassembled and STAGED. Only `send` falls through to the message
				 * path, which is the ONE answer that means "this is prose" — so a command
				 * can never be quietly turned back into prose by a later re-read of the
				 * text, and a draft the planner called prose can never be claimed by a
				 * command (QA round 2, Q4).
				 *
				 * Prose is also what an ARMED-ONLY command's word makes this draft, which
				 * is why `/goal` in a sentence falls through here instead of being moved
				 * to the front: that arming is the popup PICK's gesture, and only a pick
				 * produces the staged line that arms it.
				 */
				/*
				 * THE SEND KEY, THROUGH THE ONE PREDICATE. Computed once here so both
				 * arms below agree on whether this press sends, and so the planner
				 * arm can hand the press's mode to the submit that follows (the
				 * hook's own key handler would re-answer without it).
				 */
				const sendKey = sendKeyOf(
					{
						key: event.key,
						shiftKey: event.shiftKey,
						ctrlKey: event.ctrlKey,
						metaKey: event.metaKey,
						altKey: event.altKey,
						isComposing: event.nativeEvent.isComposing,
						keyCode: event.keyCode,
					},
					sendChordBindings(useUiPreferencesStore.getState().shortcutBindings),
				);
				if (sendRefused && sendKey) {
					/*
					 * NOTHING CAN ANSWER, so Enter does not send. The button was already
					 * disabled and the key was not: measured live, typing with no provider
					 * connected and pressing Enter issued `sessions.create` and
					 * `sessions.message`, and the message landed in the transcript waiting
					 * for an agent that could never run (QA round 2 R2-Q2). Typing stays
					 * allowed -- the box is where the failure is explained -- and the
					 * status line under it carries the Connect action.
					 */
					event.preventDefault();
					/*
					 * AND IT SAYS SO. The refusal is right and silent, and the placeholder
					 * that explained it disappears the moment the user types: "Enter did
					 * nothing" with no reason is the complaint (UX round 3 U13). The line
					 * clears itself, so it cannot become furniture. The PRESS raises the same
					 * line through the same call (U27).
					 */
					explainRefusedSend();
					return;
				}
				if (sendKey) {
					const plan = planForDraft(newMessage, caret);
					if (plan.kind !== "send") {
						event.preventDefault();
						void applyPlan(plan, newMessage, caret);
						return;
					}
					/*
					 * THE QUEUED SECRET ASK'S CONFIRM, ON THE KEY ROAD ITSELF.
					 *
					 * THIS IS WHERE ENTER ACTUALLY LEAVES, and it is not the form: with a
					 * `send` plan this branch falls through to `handleKeyDown`, which
					 * `preventDefault`s the key and calls the hook's own submit — so a guard
					 * on the form's `onSubmit` alone would never see a keystroke. Refusing
					 * HERE (rather than wrapping the hook's `onSubmit`) keeps the confirm in
					 * the same place as the plan decision it follows.
					 */
					if (guardSecretSend(newMessage)) {
						event.preventDefault();
						return;
					}
					/*
					 * THE MODE RIDES THE SUBMIT, not the key handler below. The hook's
					 * own key handler re-answers the send key without this press's
					 * mode (it sees no composer, only the event), so the send plan
					 * submits directly with the press's own delivery selection.
					 */
					event.preventDefault();
					submitMessage({ delivery: sendKey.delivery });
					return;
				}
				handleKeyDown(event);
			},
			/*
			 * WHAT THIS ARRAY DOES NOT NAME, AND WHAT THAT COSTS (agent review round 1,
			 * MINOR 3 - recorded rather than fixed). The body now reads `sendRefused` and
			 * calls `explainRefusedSend`, and the array names neither: `isInputDisabled` is
			 * listed because the body's own first guard reads it. A provider connected
			 * while an untouched draft sits in the box can therefore leave a handler built
			 * for an earlier render still answering with `sendRefused === true`.
			 *
			 * THE STALE BRANCH IS A SILENT NO-OP, NOT A LATE SENTENCE, and that is the
			 * fact the recording understated: Enter is `preventDefault`ed and returns, and
			 * the cue the branch raises on its way out lands on a line gated by the live
			 * facts the stale read is wrong about - the block line under the box renders
			 * only while `sendBlock` is set (D4, onboarding friction 2026-11) - so with a
			 * provider now connected the press is counted for a line that draws NOTHING.
			 * The reader presses Enter on a composer that can send, and the app answers
			 * nobody.
			 *
			 * THAT GATE IS NAMED BY ITS OWN TEXT, NOT BY A LINE NUMBER, and the reason is the
			 * history of this one sentence (agent review round 3, MINOR 1): three rounds have
			 * now quoted three different numbers for the same gate - `:7122`, then `:7175`,
			 * which the very commit that wrote it had already pushed to `:7177`, because the
			 * anchor was recorded in the same change that added lines above it. A reference
			 * that invalidates itself as it is written is worse than no reference, and what
			 * the sibling recording one fact with one reference is for (round 2's NIT 1) is
			 * a reference a reader can still resolve. The gate's own text is that reference,
			 * and this file moves past it only when the gate itself changes.
			 *
			 * WHY IT STAYS OPEN. The omission is pre-existing (the base's inline
			 * `(noProvider || noModel)` was equally unlisted), and closing it means
			 * rebuilding this handler on every provider change - a behavioural change of
			 * its own, with its own review, rather than a tidy-up to fold in here.
			 */
			[
				paidDraft,
				slash,
				handleSlashPick,
				handleSlashExtend,
				skills,
				handleSkillPick,
				guardSecretSend,
				handleKeyDown,
				handleCredentialKeyDown,
				handleQuoteUndoRedo,
				quoteSpans,
				replies,
				conversationId,
				commitQuoteBufferChange,
				pushQuoteUndo,
				secretConfirm,
				cancelSecretConfirm,
				planForDraft,
				applyPlan,
				newMessage,
				caret,
				isInputDisabled,
				aside,
				asideSessionId,
				asideStreaming,
				asideAdoptQueue,
			],
		);

		/*
		 * The chip's own ref, so the composer can be asked to open it.
		 *
		 * A bare `/move` focuses this chip and opens its menu instead of mounting a
		 * dialog that hosted a copy of it (design § 5.2, settled by the measured menu
		 * clipping inside the dialog): one control, one write path. The composer is the
		 * owner of the chip, so the request travels through its handle rather than
		 * through a store or an event, which keeps the "only one chip" rule true by
		 * construction.
		 */
		const cwdChipRef = useRef<DirectoryIndicatorHandle>(null);
		const [composerPickerHost, setComposerPickerHost] =
			useState<HTMLDivElement | null>(null);

		/*
		 * The one place focus is given to this box, and the reason it is one place:
		 * handing focus over is the moment the box becomes ours again, so a pointer
		 * interaction from BEFORE the call stops counting as the user's and the ask
		 * gate may hand focus here again. Both the imperative handle and the
		 * handler registry below (see `composer-field.ts`) publish THIS function
		 * rather than a copy, so a new call site cannot forget the reset.
		 */
		const focusInput = useCallback(
			(options?: { preventScroll?: boolean }) => {
				composerPointerTouched = false;
				/*
				 * `preventScroll` is READ EXPLICITLY rather than forwarded: this is the
				 * composer's focus door, not a channel to `focus()`'s option bag, and a
				 * caller that passes an event object or a mode string (a natural mistake
				 * for a handler bound straight to `focusInput`) must not reach the browser
				 * through it. Everything else the dictionary could carry is dropped here.
				 */
				textareaRef.current?.focus({
					preventScroll: options?.preventScroll === true,
				});
			},
			[textareaRef],
		);

		/*
		 * THE PRESS'S DRAFT-CONSUME (UX round 1, U4), guarded by the one predicate
		 * that separates "an answer the press just consumed" from "a message the
		 * user is writing": `approvalAnswerValue` returns a verdict only for the
		 * shipped words and the card's own ordinals, and `null` for everything
		 * else - so prose, a partial token, or an unrelated draft is left exactly
		 * where it was. Emptying through `handleChange` retires the persisted
		 * draft with the box, the same write path a user's backspace takes.
		 */
		const consumeApprovalAnswerDraft = useCallback(() => {
			if (approvalAnswerValue(newMessage) === null) return;
			setNewMessage("");
		}, [newMessage, setNewMessage]);

		useImperativeHandle(ref, () => ({
			focusInput,
			openWorkingDirectoryMenu: () => {
				cwdChipRef.current?.openMenu();
			},
			submitNow: () => {
				if (inline.active) {
					void inline.submit();
					return;
				}
				/*
				 * THE RETRY DOOR ANSWERS TO THE SAME GUARD AS ENTER. Retry replays this
				 * box's text without the user typing it again, so a password left in the
				 * box by a failed send would otherwise leave through the one door the
				 * written word did not open.
				 */
				if (guardSecretSend(newMessage)) return;
				submitMessage();
			},
			consumeApprovalAnswerDraft,
			draftFailoverQuestion: (expectedConversationId) => {
				if (inline.active) return;
				// Recheck at press time: pane switches can reuse this ref and a masked
				// input can have claimed the draft since the error was painted.
				if (
					!conversationId ||
					conversationId !== expectedConversationId ||
					isInputDisabled ||
					secretAsk ||
					isArmed(captureRef.current) ||
					isTyping(captureRef.current)
				)
					return;
				// The same writer as dictation preserves existing text, including during
				// an outstanding send-clear. This action never submits or quotes the error.
				appendTranscriptText(
					translateRaw("ui.chat.canonical.notice.failover_draft"),
				);
				focusInput();
			},
		}));

		/*
		 * The composer's focus hand-off, published to the surfaces that are not
		 * handed this component's handle - today the transcript's Quote toolkit,
		 * which stages a quote and then wants the caret in the box (design round 1,
		 * D2; UX round 1, U1). Registered here rather than rebuilt there so that
		 * `focusInput` stays the single place focus is given, flag reset included;
		 * see `composer-field.ts`.
		 */
		/*
		 * The node that hand-off focuses, as the registry has to be able to name it
		 * (review round 1, NIT 1): a caller that reports WHERE the caret landed has
		 * to be able to compare against the same element, and a document query can
		 * name a second composer. A callback rather than the element, so the effect
		 * below is not re-run every time the textarea is replaced by a pane switch.
		 */
		const composerNode = useCallback(() => textareaRef.current, [textareaRef]);
		useEffect(() => {
			if (focusScope !== undefined) {
				return registerComposerFocus(focusInput, composerNode, focusScope);
			}
			// The primary composer owns both the unscoped slot (palette/drawer
			// restores) and its own `conversationId` scope so transcript/gate/ask
			// callers can address it by id while explicit scopes (e.g. unmounted
			// side-conversation tabs) never fall back to the main composer.
			const unregisterPrimary = registerComposerFocus(focusInput, composerNode);
			const unregisterConversation = conversationId
				? registerComposerFocus(focusInput, composerNode, conversationId)
				: undefined;
			return () => {
				unregisterPrimary();
				unregisterConversation?.();
			};
		}, [focusInput, composerNode, focusScope, conversationId]);

		/*
		 * Live inline quote insertion registered for this conversation so Quote
		 * presses from the transcript or canvas insert at the user's tracked
		 * collapsed cursor (or append when untouched/non-collapsed or during a
		 * masked credential capture).
		 */
		// biome-ignore lint/correctness/useExhaustiveDependencies: `textareaRef.current` is read at event time to get the live selection range without lagging behind async `selectionchange`.
		const handleInsertInlineQuote = useCallback(
			(quote: { id?: string; text: string; sourceRecordId?: string }) => {
				if (!conversationId || isInputDisabled || !quote.text) return;
				const currentBuffer = bufferNow.current;
				const currentReplies = repliesRef.current;
				const index = nextQuoteIndex(currentBuffer, currentReplies);
				const indexedReply: Reply & { index: number } = {
					id: quote.id ?? uuidv4(),
					text: quote.text,
					index,
					...(quote.sourceRecordId !== undefined
						? { sourceRecordId: quote.sourceRecordId }
						: {}),
				};
				// Never splice a quote chip inside an active masked credential span.
				// If a same-tick programmatic quote mutation already queued a caret
				// (`pendingCaret.current !== null`), read `lastSelectionRef.current`
				// instead of the not-yet-committed DOM `selectionStart`. Otherwise,
				// read the live textarea selection directly when touched.
				const field = textareaRef.current;
				const targetSelection: TrackedSelection | null = isTyping(
					captureRef.current,
				)
					? null
					: pendingCaret.current !== null
						? lastSelectionRef.current
						: lastSelectionRef.current.touched && field
							? {
									touched: true,
									start: field.selectionStart,
									end: field.selectionEnd,
								}
							: lastSelectionRef.current;
				const { nextBuffer, nextCaret } = insertQuoteAt(
					currentBuffer,
					targetSelection,
					indexedReply,
				);
				const nextReplies = [...currentReplies, indexedReply];
				rememberQuoteGraveyard(conversationId, [indexedReply]);
				const resolvedCaret = commitQuoteBufferChange({
					prevBuffer: currentBuffer,
					nextBuffer,
					nextReplies,
					nextCaret,
					markInput: true,
				});
				pushQuoteUndo({
					before: currentBuffer,
					after: nextBuffer,
					beforeReplies: [...currentReplies],
					afterReplies: nextReplies,
					beforeCaret: targetSelection?.touched
						? targetSelection.end
						: currentBuffer.length,
					afterCaret: resolvedCaret,
				});
				focusInput();
			},
			[
				commitQuoteBufferChange,
				conversationId,
				isInputDisabled,
				pushQuoteUndo,
				focusInput,
			],
		);

		useEffect(() => {
			if (!conversationId) return;
			return registerComposerQuoteInserter(
				conversationId,
				handleInsertInlineQuote,
			);
		}, [conversationId, handleInsertInlineQuote]);

		const handleClearQuoteChip = useCallback(
			(span: QuoteSpan) => {
				if (!conversationId || isInputDisabled) return;
				rememberQuoteGraveyard(conversationId, replies);
				const { nextBuffer, nextCaret } = removeQuoteSpan(newMessage, span);
				const nextReplies = pruneOrphanedInlineReplies(nextBuffer, replies);
				const resolvedCaret = commitQuoteBufferChange({
					prevBuffer: newMessage,
					nextBuffer,
					nextReplies,
					nextCaret,
					syncReplies: nextReplies !== replies,
				});
				pushQuoteUndo({
					before: newMessage,
					after: nextBuffer,
					beforeReplies: [...replies],
					afterReplies: nextReplies,
					beforeCaret: caret,
					afterCaret: resolvedCaret,
				});
				focusInput();
			},
			[
				commitQuoteBufferChange,
				conversationId,
				isInputDisabled,
				replies,
				newMessage,
				caret,
				pushQuoteUndo,
				focusInput,
			],
		);

		const handleSelectQuoteCaret = useCallback(
			(offset: number) => {
				const field = textareaRef.current;
				pendingSelectionRef.current = null;
				pendingCaret.current = null;
				lastSelectionRef.current = {
					touched: true,
					start: offset,
					end: offset,
				};
				setCaret(offset);
				setFieldSelection({ start: offset, end: offset });
				focusInput();
				field?.setSelectionRange(offset, offset);
			},
			[focusInput, textareaRef],
		);

		const handleSelectQuoteSpan = useCallback(
			(span: QuoteSpan) => {
				const field = textareaRef.current;
				pendingSelectionRef.current = null;
				pendingCaret.current = null;
				lastSelectionRef.current = {
					touched: true,
					start: span.start,
					end: span.end,
				};
				setCaret(span.end);
				setFieldSelection({ start: span.start, end: span.end });
				focusInput();
				field?.setSelectionRange(span.start, span.end, "forward");
			},
			[focusInput, textareaRef],
		);

		const handleQuoteCopyOrCut = useCallback(
			(event: ClipboardEvent<HTMLTextAreaElement>, isCut: boolean) => {
				if (quoteSpans.length === 0) return;
				const field = event.currentTarget;
				const rawStart = field.selectionStart;
				const rawEnd = field.selectionEnd;
				if (rawStart === rawEnd) return;
				const snapped = snapQuoteSelection(quoteSpans, rawStart, rawEnd);
				const start = snapped ? snapped.start : rawStart;
				const end = snapped ? snapped.end : rawEnd;
				const spanned = quoteSpans.filter(
					(span) => span.start < end && span.end > start,
				);
				if (spanned.length === 0) return;

				const seenIds = new Set<string>();
				const copiedReplies: Reply[] = [];
				for (const span of spanned) {
					if (seenIds.has(span.reply.id)) continue;
					seenIds.add(span.reply.id);
					copiedReplies.push(span.reply);
				}
				const selectedText = newMessage.slice(start, end);
				event.preventDefault();
				event.clipboardData?.setData("text/plain", selectedText);
				event.clipboardData?.setData(
					QUOTE_CLIPBOARD_MIME,
					JSON.stringify(copiedReplies),
				);
				if (conversationId) {
					rememberQuoteGraveyard(conversationId, copiedReplies);
				}
				if (!isCut || isInputDisabled) return;

				const { nextBuffer, nextCaret } = removeQuoteSpan(newMessage, {
					start,
					end,
				});
				const nextReplies = pruneOrphanedInlineReplies(nextBuffer, replies);
				const resolvedCaret = commitQuoteBufferChange({
					prevBuffer: newMessage,
					nextBuffer,
					nextReplies,
					nextCaret,
					syncReplies: nextReplies !== replies,
				});
				pushQuoteUndo({
					before: newMessage,
					after: nextBuffer,
					beforeReplies: [...replies],
					afterReplies: nextReplies,
					beforeCaret: end,
					afterCaret: resolvedCaret,
				});
			},
			[
				commitQuoteBufferChange,
				quoteSpans,
				newMessage,
				conversationId,
				isInputDisabled,
				replies,
				pushQuoteUndo,
			],
		);

		/*
		 * ---------------------------------------------------------------------
		 * The chip's `x`: throwing a credential away, in one edit
		 * ---------------------------------------------------------------------
		 *
		 * The chip's control is the ONLY way to clear a reference, and it is the
		 * composer's alone: the transcript's chip has none, because a sent message
		 * cannot be un-sent (`credential-citation.tsx` states what one would take).
		 *
		 * WHAT IT DESTROYS, said plainly because the operator is told it too: the
		 * payload is dropped from the map, and the value lived only there — the store on
		 * the runtime is written at SUBMIT, so a reference dropped here was never
		 * anywhere else, and only the operator can supply it again. That is why this
		 * raises the durable sentence that names the key and offers the way back (the
		 * copy that speaks a refusal left this module with the state that could show it -
		 * R5-2), and why it is not offered on a marker nothing backs: there is nothing
		 * behind that chip to clear.
		 *
		 * ONE EDIT, through the same door the mint uses (`applyCapture`), so the buffer,
		 * the caret and the persisted draft move together and the empty-buffer guards
		 * the mint relies on apply unchanged. The capture is re-synced with the
		 * `"arrival"` origin — an app-initiated edit has neither the ARM nor the OPEN
		 * power (§2's negative case), which is what keeps a marker's removal from
		 * re-anchoring a latched arm onto some other `/credential` in the line.
		 *
		 * A LIVE MASKED SPAN IS ENDED BY IT, and that is the caret rule rather than an
		 * oversight: the click moves the caret to the marker's start, so the mask span's
		 * caret test fails and the held value is dropped with the state
		 * (`syncCapture`'s "the caret left" branch) — exactly what clicking elsewhere in
		 * the text already does. The alternative is a control that silently leaves a
		 * half-typed secret armed in a buffer it no longer describes.
		 *
		 * IT ANSWERS TO THE REFUSAL, and the rebase onto #308's base is what made that a
		 * requirement rather than a courtesy: the refused composer is `readOnly` now,
		 * not `disabled`, so the box stays focusable and a control painted over it can
		 * still be pressed - where a `disabled` textarea made the whole region inert.
		 * This path WRITES into the buffer and discards a payload, so it carries the
		 * same `isInputDisabled` predicate every other writer on the rebased base
		 * carries (`handleSubmit`, `handleComposerKeyDown`, `handlePaste`,
		 * `handleStartRecording`), asked FIRST for the same reason they ask it first.
		 * The layer stops RENDERING the control while the composer refuses rather than
		 * leaving a pressable `x` that does nothing: a control that cannot act is not
		 * shown, which is the rule the transcript's chipless turn already follows.
		 *
		 * THE SENTENCE GOES TO TWO CHANNELS, AND THE UNDO KEEPS IT OFFERABLE (UX round
		 * 1, U2). It used to live only in a sonner toast, which retires in 3.5-6.5s while
		 * the notice line — the channel carrying every other credential-fate sentence in
		 * this flow, at the operator's own focus — stayed blank, and `Cmd+Z` restored
		 * nothing (all three measured: `C2`-`C5`, `E1`-`E3`). So the words go on the
		 * notice line, where they stay until the next edit, AND the toast carries an
		 * `Undo` — the shape `composer-status-row.tsx` already gives a cheap destructive
		 * step. That is why the payload is HELD rather than dropped here: it is what the
		 * undo restores, and it was already held for the duration anyway.
		 *
		 * ONE EDIT, through the same door the mint uses (`applyCapture`), so the buffer,
		 * the caret and the persisted draft move together and the empty-buffer guards
		 * the mint relies on apply unchanged. The capture is re-synced with the
		 * `"arrival"` origin — an app-initiated edit has neither the ARM nor the OPEN
		 * power (§2's negative case), which is what keeps a marker's removal from
		 * re-anchoring a latched arm onto some other `/credential` in the line.
		 *
		 * A LIVE MASKED SPAN IS ENDED BY IT, and that is the caret rule rather than an
		 * oversight: the click moves the caret to the marker's start, so the mask span's
		 * caret test fails and the held value is dropped with the state
		 * (`syncCapture`'s "the caret left" branch) — exactly what clicking elsewhere in
		 * the text already does. The alternative is a control that silently leaves a
		 * half-typed secret armed in a buffer it no longer describes.
		 *
		 * FOCUS GOES BACK THROUGH `focusInput`, the composer's single door — the control
		 * that had focus unmounts with the chip, and the browser otherwise drops focus to
		 * `document.body`: no ring anywhere, and the operator's next keystroke going
		 * nowhere — and `composer-field.ts`'s rule for why the door rather than the node.
		 * A direct `.focus()` here would leave `composerPointerTouched` set, which
		 * SUPPRESSES the ask gate's next automatic hand-off, and a second implementation
		 * of the hand-off is exactly what that registry exists to make impossible.
		 * Applied HERE rather than through the reply chip's pending-ref effect because
		 * the node it focuses does not unmount: the textarea outlives the chip that sat
		 * over it, which is the one thing the quote's control cannot say.
		 */
		/** One clear, held open while its toast offers the undo. */
		type PendingClear = {
			index: number;
			payload: CredentialPayload;
			cleared: { buffer: string; caret: number; removed: string };
			/** The toast offering this undo, so it can be withdrawn with the offer. */
			toastId: string | number | null;
		};
		/*
		 * DECLARED HERE, ABOVE THE KEY CHAIN, AND THAT IS LOAD-BEARING RATHER THAN
		 * TIDY (UX round 2, U8). The composer's own `Cmd+Z` is where a credential
		 * edit's undo belongs — `#302`'s locked-run handler beside this one states the
		 * rule: the box was written by a component, so the platform's undo has no
		 * entry that restores it — and the key chain is declared ABOVE this block, so
		 * a callback it names has to exist here. A `const` declared below a
		 * `useCallback` whose dependency array names it is in the temporal dead zone
		 * during that render and the component throws, which is the trap
		 * `isInputDisabled`'s own comment records.
		 */
		const pendingClearRef = useRef<PendingClear | null>(null);
		/*
		 * THE BUFFER AS THE UNDO MUST SEE IT, which is the LIVE one rather than this
		 * render's. The toast's action closure is built in the render that performed
		 * the clear, so a `newMessage` read from that closure is the buffer BEFORE the
		 * splice — and the undo's own guard compares against the buffer the clear
		 * PRODUCED, so it would refuse every time and restore nothing (caught by the
		 * `credential-pill-cleared-undone` story, which is why that story exists). A
		 * ref written after each commit is what makes the handler independent of which
		 * render it was created in.
		 */
		const bufferRef = useRef(newMessage);
		useLayoutEffect(() => {
			bufferRef.current = newMessage;
		}, [newMessage]);

		/**
		 * Close a clear off for good: the undo is over, so the value goes.
		 *
		 * THE SLOT IS PASSED BY IDENTITY, and that is the whole of the correctness here
		 * rather than a convenience: sonner dismisses a toast when its action button is
		 * clicked, so this runs on the SAME click that runs the undo — and a version
		 * that deleted `slot.index`'s payload unconditionally would drop the value the
		 * undo had just restored, or race the undo to the payload and leave the restored
		 * marker UNBACKED. A slot that is no longer the current one (the undo ran, or a
		 * newer clear replaced it) is a no-op here.
		 */
		const retireClear = useCallback((slot: PendingClear) => {
			if (pendingClearRef.current !== slot) return;
			pendingClearRef.current = null;
			payloadsRef.current.delete(slot.index);
		}, []);

		/**
		 * The clear's own undo, run from either route: the marker and the payload
		 * back, in one edit, or the reason it cannot be.
		 *
		 * ONE MECHANISM, TWO ROUTES (UX round 2, U8). The toast's action and the
		 * composer's `Cmd+Z` are the same edit asked for twice — a gesture that
		 * disappears with its toast, and the reflex key that already exists in this
		 * composer for the credential command-lock — so the mechanics live here once,
		 * and each caller does its own follow-up (the toast returns focus to the box,
		 * the key press does not need to: the box already has it).
		 *
		 * IT REFUSES WHEN THE BUFFER HAS MOVED ON, which is the guard that makes the
		 * recorded offset safe to use: the operator may have typed since the clear, and
		 * an insert at a stale offset would corrupt their prose.
		 * `restoreClearedCredential` answers `null` for exactly that case (and for a
		 * clear that spliced nothing).
		 *
		 * NO REFUSAL SENTENCE EXISTS ANY MORE (code review round 5, R5-2). `restoreClear`'s
		 * `stale` register was the only reachable state of that copy, and R4-6's guard made
		 * it unreachable: the withdrawal effect retires a slot on exactly the predicate the
		 * splice refuses on (`slot.cleared.buffer !== newMessage` against
		 * `buffer !== cleared.buffer`), both are layout effects on `[newMessage]`, so a
		 * gesture either finds the slot current - and the buffer the clear produced, which
		 * restores - or finds it already withdrawn. The string and its register are gone
		 * from `credential-capture.ts` rather than left as a rule nothing can reach.
		 */
		const restoreClear = useCallback(
			(slot: PendingClear): boolean => {
				/*
				 * A SLOT THAT IS NO LONGER CURRENT CANNOT BE RESTORED, BY EITHER ROUTE (code
				 * review round 4, R4-6). The toast's own action closure survives its dismissal
				 * for the exit animation and stayed pressable for ~50ms, answering with U12's
				 * false sentence while the chip was visibly back; the same guard covers a
				 * superseded slot whose offer has not been withdrawn yet.
				 */
				if (pendingClearRef.current !== slot) return false;
				const restored = restoreClearedCredential({
					buffer: bufferRef.current,
					cleared: slot.cleared,
				});
				// Silent by design (see the note above the callback): a buffer the clear no
				// longer describes is a slot the withdrawal has already retired, so there is
				// no offer left to answer.
				if (!restored) return false;
				/*
				 * THE PAYLOAD COMES BACK FROM THE SLOT, not from the map, and that is what
				 * makes the undo independent of the toast's own dismissal order: sonner
				 * retires the toast on the same click, so `retireClear` may already have
				 * deleted the map entry by the time this runs. Re-setting it means the
				 * restored marker is a BACKED chip in either order, which is the state the
				 * reviewer's requirement names ("restore the marker AND the payload").
				 */
				payloadsRef.current.set(slot.index, slot.payload);
				if (pendingClearRef.current === slot) pendingClearRef.current = null;
				/*
				 * AND THE OFFER GOES WITH THE EDIT IT WAS HONOURED BY (UX round 3, U12). The
				 * withdrawal effect only inspects the CURRENT slot and returns early on
				 * `null`, so a restore that arrives on the composer's own `Cmd+Z` left the
				 * toast standing - measured: the chip visibly back in the message while the
				 * toast still offered `Undo` and, pressed, answered "cannot be put back".
				 * The app's most trust-sensitive sentence was false in the state its own key
				 * produces. Sonner only dismisses on its own action's click, so the success
				 * path dismisses it here, by the id the raiser returned.
				 */
				if (slot.toastId !== null) dismissToast(slot.toastId);
				applyCapture({
					capture: syncCapture(
						captureRef.current,
						restored.buffer,
						restored.caret,
						"arrival",
					),
					buffer: restored.buffer,
					caret: restored.caret,
				});
				// The sentence described the buffer the clear produced; the reference is
				// back, so it is stale by the rule the retirement effect for the notice uses.
				setClearedReference(null);
				return true;
			},
			[applyCapture, setClearedReference],
		);

		/**
		 * The offer never outlives what it can do (UX round 2, U7 / R2-2 / Q-R2-1).
		 *
		 * `restoreClearedCredential` refuses once the buffer has moved, so the toast
		 * that offers the undo can only act while the buffer is still the one the clear
		 * produced — and the notice line already compares exactly that (`held.over !==
		 * newMessage`). This is the same comparison applied to the toast: the first
		 * edit withdraws it, with its payload, rather than leaving a live-looking
		 * button whose click silently does nothing. Withdrawing it is honest because the
		 * durable line already carries the fact and the way back; the refusal itself is
		 * silent by design (R5-2), since the only state that could speak it is the one this
		 * effect retires.
		 *
		 * The toast is dismissed by its own id, the id `showWarningToast` returned; a
		 * slot that is no longer current (a newer clear replaced it, or the undo ran)
		 * is a no-op, the same identity rule `retireClear` states.
		 */
		useLayoutEffect(() => {
			const slot = pendingClearRef.current;
			if (slot === null) return;
			if (slot.cleared.buffer === newMessage) return;
			if (slot.toastId !== null) dismissToast(slot.toastId);
			retireClear(slot);
		}, [newMessage, retireClear]);

		/**
		 * The clear on the composer's own undo key (UX round 2, U8), beside `#302`'s
		 * locked-run undo and ahead of it in the chain.
		 *
		 * WHY IT IS AHEAD, stated as what is true rather than as an exclusion (code
		 * review round 3, R3-3): the two CAN both be live - a locked run's record is
		 * retired on a textarea `onChange`, and a clear is a PROGRAMMATIC write, which
		 * that rule explicitly does not fire on - so this sits first because the clear is
		 * the more recent destructive edit and the key should undo the newer one first.
		 * A second press then reaches `#302`'s handler and undoes the older edit, which
		 * is the LIFO the composer's other undos use. A `false` here hands the keystroke
		 * on, exactly as `handleLockedRunUndo` does.
		 */
		const handleClearedUndo = useCallback(
			(event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
				const slot = pendingClearRef.current;
				if (slot === null) return false;
				if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey)
					return false;
				if (event.key.toLowerCase() !== "z") return false;
				restoreClear(slot);
				return true;
			},
			[restoreClear],
		);

		const undoClear = useCallback(
			(slot: PendingClear) => {
				if (restoreClear(slot)) focusInput();
			},
			[focusInput, restoreClear],
		);
		const clearCredential = useCallback(
			(index: number) => {
				if (isInputDisabled) return;
				const payload = payloadsRef.current.get(index);
				if (!payload) return;
				const cleared = clearCitedCredential({
					buffer: newMessage,
					payload,
				});
				// Nothing spliced: the marker's tail was edited by hand, or the text is gone
				// already. The buffer, the map and the notice are all left alone rather than
				// reporting a removal that did not happen.
				if (!cleared.cleared) return;
				/*
				 * THE PAYLOAD IS HELD, NOT DROPPED (U2). It is what the undo restores, so it
				 * lives until the toast offering the undo retires; a clear that arrives while
				 * a previous undo is still open closes THAT one off first, so two undos can
				 * never both hold a payload.
				 */
				const previous = pendingClearRef.current;
				if (previous) {
					pendingClearRef.current = null;
					payloadsRef.current.delete(previous.index);
					/*
					 * AND ITS TOAST (UX round 3, U13; code review round 3, R3-4). The
					 * withdrawal effect only ever inspects the CURRENT slot, so retiring the
					 * previous one here left a live-looking `Undo` on a removal the app can no
					 * longer reverse - measured: two clears, one edit, and the older offer
					 * still stood while pressing it refused. The offer must not outlive its
					 * ability by either route, and this is the one site that knows the older
					 * slot is going.
					 */
					if (previous.toastId !== null) dismissToast(previous.toastId);
				}
				const slot: PendingClear = {
					index,
					payload,
					cleared,
					toastId: null,
				};
				pendingClearRef.current = slot;
				applyCapture({
					capture: syncCapture(
						captureRef.current,
						cleared.buffer,
						cleared.caret,
						"arrival",
					),
					buffer: cleared.buffer,
					caret: cleared.caret,
				});
				setClearedReference({
					key: payload.key,
					index,
					over: cleared.buffer,
				});
				/*
				 * THE TOAST'S WORDS ARE ITS OWN (UX round 2, U9). It used to print the
				 * notice line's whole sentence — 110 characters twice at once, with the
				 * `Undo` immediately beside "its value is gone", a claim the button
				 * contradicts for as long as the button exists. The durable channel keeps
				 * the fact and the manual path; this one says what it alone can do, which
				 * is name the reference that went and offer to put it back.
				 *
				 * ITS ID IS KEPT, because the offer must not outlive its ability: the
				 * effect above withdraws the toast on the first edit that would make the
				 * undo refuse, and a toast can only be withdrawn by the id it was raised
				 * with.
				 */
				/*
				 * THE SLOT'S LIFE IS THE SENTENCE'S LIFE (code review round 4, R4-2). It used
				 * to end with the toast - sonner's four-second default, and a manual dismissal
				 * sooner - while the sentence on the notice line lives until the next edit, so
				 * at +10s the line still promised `⌘Z` and one real press restored nothing,
				 * silently. The undo now holds until the buffer it describes changes (the same
				 * comparison the sentence retires on, in the effect above), which keeps U8's
				 * cheap path real for as long as the app says it is; the toast is one route to
				 * it, not the lifetime. `onAutoClose`/`onDismiss` no longer retire anything,
				 * and they must not: a dismissal would put the line back in exactly the state
				 * this fix removes.
				 */
				slot.toastId = showWarningToast(clearedToastLine(index), {
					action: {
						label: credentialClearUndoLabel(),
						onClick: () => undoClear(slot),
					},
				});
				focusInput();
			},
			/*
			 * `retireClear` is NOT a dependency any more, and that is R4-2's change showing in the
			 * list: this callback no longer retires anything on the toast's own retirement -
			 * the slot now lives exactly as long as the sentence that names the undo, and the
			 * effect above is the one place that ends both.
			 */
			[
				applyCapture,
				focusInput,
				isInputDisabled,
				newMessage,
				setClearedReference,
				undoClear,
			],
		);

		/*
		 * Whether the suggestion chips are inert.
		 *
		 * The draft case is not the composer being disabled - the box is very much
		 * live - it is that a suggestion press REPLACES what the box holds, so while
		 * the user is mid-draft the chips are disabled rather than the press being
		 * allowed to clobber a sentence they are writing (round 1, U2). DISABLED, not
		 * hidden: the band must not move while they type, and a chip vanishing under
		 * a keystroke is a reflow they watch. The styling is the app's existing
		 * disabled contract, which is a colour change and never opacity - the
		 * disabled ink role, as `variant="ghost"` already carries.
		 *
		 * Defined here rather than beside the sample because it reads the box's
		 * CURRENT text, which `useMessageInput` owns further down.
		 */
		const suggestionsDisabled =
			Boolean(inline.active) ||
			isInputDisabled ||
			isRecording ||
			isTranscribing ||
			newMessage.trim().length > 0;

		/*
		 * Fallback for hosts without `field-sizing: content`. In Electron the
		 * browser handles edits, wrapping, font loads and placeholder changes
		 * up to `max-h`, without a measurement or an inline height override.
		 *
		 * `newMessage`, `isRecording`, `isTranscribing` and `isPreparing` are
		 * triggers, not reads: the body only touches the ref, so the linter sees
		 * them as surplus. They are what tell the textarea to re-measure, and
		 * removing them leaves it stuck at its previous height after a
		 * transcription lands or a draft is restored.
		 *
		 * `isPreparing` is here because the press opens the recording lane in the
		 * same frame and the field must settle in THAT commit: re-measured only at
		 * the handover it changed height a second time (34px to 28px at a 520px
		 * column, where the placeholder swap to "Recording" wraps differently), so
		 * one press cost two height changes (design round 3, D14).
		 */
		const fontFamily = useUiPreferencesStore((state) => state.fontFamily);
		const fontScale = useUiPreferencesStore((state) => state.fontScale);
		const gatedEmpty = Boolean(hostNotice?.blocksInput) && visibleText === "";
		const emptyIdle =
			visibleText === "" && !isRecording && !isTranscribing && !isPreparing;
		const hasMeasuredNonEmpty = useRef(false);
		const autosizeStateRef = useRef({ emptyIdle, gatedEmpty });
		autosizeStateRef.current = { emptyIdle, gatedEmpty };
		const prevAutosizeRef = useRef<{
			conversationId: string | undefined;
			text: string;
			clientWidth: number;
			recording: boolean;
			transcribing: boolean;
			preparing: boolean;
			fontFamily: string;
			fontScale: number;
		}>({
			conversationId,
			text: "",
			clientWidth: 0,
			recording: false,
			transcribing: false,
			preparing: false,
			fontFamily,
			fontScale,
		});
		useEffect(() => {
			if (NATIVE_TEXTAREA_SIZING) return;
			const el = textareaRef.current;
			if (!el) return;
			// On a fresh mount with an empty idle composer, CSS already sizes the
			// single-line box: skip `height = "auto"` + `scrollHeight` forced reflow
			// while still measuring once the field becomes non-empty or clears back.
			// Host-gated empty boxes (`hostNotice?.blocksInput`) are measured by the
			// dedicated `gatedEmpty` layout effect below.
			const prev = prevAutosizeRef.current;
			if (emptyIdle && !hasMeasuredNonEmpty.current) {
				prevAutosizeRef.current = {
					conversationId,
					text: visibleText,
					clientWidth: 0,
					recording: isRecording,
					transcribing: isTranscribing,
					preparing: isPreparing,
					fontFamily,
					fontScale,
				};
				return;
			}
			const next = {
				conversationId,
				text: visibleText,
				clientWidth: el.clientWidth,
				recording: isRecording,
				transcribing: isTranscribing,
				preparing: isPreparing,
				fontFamily,
				fontScale,
			};
			prevAutosizeRef.current = next;
			if (!emptyIdle) hasMeasuredNonEmpty.current = true;
			// Only skip the synchronous `height = "auto"` collapse reflow for pure
			// appends at the same textarea width (and same conversation/voice/font
			// state) that fit within the current box. Width changes, font switches,
			// replacements (e.g. wide -> narrow glyphs of identical length), deletes,
			// and clears always reset and shrink to exact content height.
			if (
				prev.conversationId === next.conversationId &&
				prev.recording === next.recording &&
				prev.transcribing === next.transcribing &&
				prev.preparing === next.preparing &&
				prev.fontFamily === next.fontFamily &&
				prev.fontScale === next.fontScale &&
				next.clientWidth === prev.clientWidth &&
				next.text.length >= prev.text.length &&
				next.text.startsWith(prev.text) &&
				el.clientHeight > 0 &&
				el.scrollHeight <= el.clientHeight
			) {
				return;
			}
			measureTextareaAutosize(el);
		}, [
			conversationId,
			emptyIdle,
			visibleText,
			textareaRef,
			isRecording,
			isTranscribing,
			isPreparing,
			fontFamily,
			fontScale,
		]);
		// Run *after* any fallback autosize. Consume once; neither a later
		// keystroke nor a resize should undo a reader's scroll or grab focus.
		useEffect(() => {
			const tail = transcriptTail.current;
			if (!tail) return;
			transcriptTail.current = null;
			const field = textareaRef.current;
			if (
				!field ||
				tail.conversationId !== conversationId ||
				tail.value !== newMessage
			)
				return;
			if (tail.scrollToTail) {
				field.setSelectionRange(field.value.length, field.value.length);
				field.scrollTop = field.scrollHeight;
			} else if (tail.restoreSelection) {
				const start = Math.min(tail.restoreSelection.start, field.value.length);
				const end = Math.min(tail.restoreSelection.end, field.value.length);
				field.setSelectionRange(start, end);
				field.scrollTop = tail.restoreSelection.scrollTop;
			}
		}, [conversationId, newMessage, textareaRef, transcriptTail]);
		useEffect(() => {
			if (NATIVE_TEXTAREA_SIZING) return;
			// Cold bundled WOFF2 faces decode asynchronously after the initial
			// autosize pass; re-measure once `loadingdone` fires so wrapped drafts
			// are never left clipped at fallback OS glyph height while still
			// preserving zero-reflow empty idle mounts.
			return attachTextareaFontLoadRefit({
				getTextarea: () => textareaRef.current,
				shouldMeasure: () =>
					!autosizeStateRef.current.gatedEmpty &&
					(!autosizeStateRef.current.emptyIdle || hasMeasuredNonEmpty.current),
				measure: measureTextareaAutosize,
			});
		}, [textareaRef]);

		/*
		 * A HOST-GATED EMPTY BOX FITS ITS SENTENCE (#1458 design r1 D3 / UX U9).
		 * When a host refuses input (`hostNotice.blocksInput`) and the box is empty,
		 * the placeholder IS the explanation of why it is dead - and the measure
		 * above runs only on a VALUE change, so a gate sentence that arrived after
		 * mount (capabilities, a selection) or a pane that narrowed kept the old
		 * one-line height: at 800 px the Skills gate read "Update Local Operator /
		 * to change skills by", with a scrollbar thumb in a read-only box.
		 * Chromium counts an overflowing placeholder in `scrollHeight` (that thumb
		 * is the proof), so the same measure is re-run whenever the placeholder,
		 * active typography (`fontFamily` / `fontScale` / async `loadingdone`), or
		 * the box's width changes, up to the same `max-h`. Chat passes no
		 * `hostNotice`, so its box is untouched.
		 */
		const fittedPlaceholder = useRef<string | null>(null);
		useLayoutEffect(() => {
			if (NATIVE_TEXTAREA_SIZING) return;
			syncGatedPlaceholderFit(
				textareaRef.current,
				gatedEmpty,
				fontFamily,
				fontScale,
				fittedPlaceholder,
			);
		});
		useEffect(() => {
			if (NATIVE_TEXTAREA_SIZING || !gatedEmpty) return;
			const el = textareaRef.current;
			if (!el) return;
			let observer: ResizeObserver | null = null;
			if (typeof ResizeObserver !== "undefined") {
				let width = el.clientWidth;
				observer = new ResizeObserver(() => {
					// Width only: the height this sets is itself a resize.
					if (el.clientWidth === width) return;
					width = el.clientWidth;
					fitGatedBox(el);
				});
				observer.observe(el);
			}
			const detachFonts = attachTextareaFontLoadRefit({
				getTextarea: () => textareaRef.current,
				shouldMeasure: () => true,
				measure: fitGatedBox,
			});
			return () => {
				observer?.disconnect();
				detachFonts();
			};
		}, [gatedEmpty, textareaRef]);

		/**
		 * THE COMPOSER'S OWN INITIATIVE TO TAKE THE CARET: the mount, and every
		 * moment a refused box becomes writable again (a target is picked, a turn
		 * ends, a secret answer is posted). Three facts decide its shape.
		 *
		 * `preventScroll` ALWAYS, because the scroll is never what this call is for:
		 * the composer asks for the caret, and the focusing steps centre the element
		 * when it is off screen - which is how the projects strip moved the whole
		 * page. Where a host WANTS the box on screen, its user says so with the
		 * gesture that reaches it (the strip's row action, a click).
		 *
		 * `autoFocus` IS THE HOST'S ANSWER on whether the claim is welcome at all
		 * (see the prop). It composes with - and does NOT replace - the guards
		 * below, because a text field that already holds the caret, a box with
		 * nothing connected, and a box that is refusing input all outrank it: the
		 * claim is skipped in every one of those states whatever the host says.
		 *
		 * THE DICTATION HAND-BACK IS THE ONE CLAIM AN OPTED-OUT HOST KEEPS, and it
		 * is why this is a falling edge rather than a second effect. A take ends with
		 * the caret on the mic control (a click focused it, or the chord), and this
		 * effect is what puts it back in the box - leaving it on the mic makes Enter
		 * re-trigger a recording instead of sending, the wrong control in the middle
		 * of the interaction this box owns. The ref is the previous render's answer,
		 * so the edge survives the two `setState`s a take's end can take (recording
		 * false while transcription is still true) and an opted-out host cannot be
		 * short-circuited by a single `if (!autoFocus) return`.
		 *
		 * Every value the body reads is in the dep list (`autoFocus`, the two
		 * dictation flags, the refusal gate, `noProvider`), so this needs no linter
		 * suppression - the effect re-runs exactly when one of the facts it answers
		 * to moves.
		 */
		const wasDictatingRef = useRef(false);
		useEffect(() => {
			const dictating = isRecording || isTranscribing;
			const dictationEnded = wasDictatingRef.current && !dictating;
			wasDictatingRef.current = dictating;
			if (!autoFocus && !dictationEnded) return;
			if (isInputDisabled || dictating) return;
			const activeElement = document.activeElement;
			if (desktopHistoryKeepsFocus(activeElement)) return;
			/*
			 * A FOCUSED TAB IS NOT A PLACE TO TAKE FOCUS FROM (UX round 1, U2). Radix
			 * activates a tab on focus, so arrowing along a tab strip can MOUNT this box
			 * (leaving a tab whose pane had no composer), and the claim below then moved
			 * the caret out of the strip mid-keystroke: the second arrow press moved a
			 * text cursor instead of the next tab. Deliberately NARROW - a tab, not
			 * "anything focused" - so the box still takes focus on an ordinary page
			 * open, where focus is on <body> or on a control the user did not just
			 * arrow with.
			 */
			const isInputFocused =
				activeElement &&
				(activeElement.tagName === "INPUT" ||
					activeElement.tagName === "TEXTAREA" ||
					activeElement.getAttribute("role") === "tab");
			/*
			 * Not while nothing is connected: the empty chat's headline invites a
			 * question and the connect card asks for a provider, and autofocus put
			 * the composer's accent outline on screen as a third, competing signal
			 * (design round 1 D5). Typing is still allowed - the user clicks in when
			 * they want to.
			 */
			if (!isInputFocused && !noProvider) {
				textareaRef.current?.focus({ preventScroll: true });
			}
		}, [
			autoFocus,
			isInputDisabled,
			isRecording,
			isTranscribing,
			textareaRef,
			noProvider,
		]);

		useEffect(() => {
			window.electron.ipcRenderer
				.invoke("get-platform-info")
				.then((info) => {
					setPlatform(info.platform);
				})
				.catch((err) => {
					console.error("Failed to get platform info:", err);
				});
		}, []);

		/*
		 * THE RECORDING ATTEMPT: the span between a start request and the moment
		 * its recorder is actually running, held as the ref so a release landing
		 * inside that span has something to act on.
		 *
		 * A push-to-talk release can land there, while `getUserMedia` is still
		 * resolving. The old shape called the recorder's own stop - a no-op when
		 * nothing is recording yet - so the release was LOST and the capture went
		 * on recording with nobody left to end it, and the two fixes since have
		 * both been about that window: the release now ABANDONS the attempt (the
		 * ref goes null, so the next press is a fresh one), and the resolving arm
		 * discards a stream whose attempt is no longer the ref's - the identity
		 * check below, which is also what stops the microphone a release would
		 * otherwise leave live.
		 */
		/*
		 * THE ATTEMPT IS ITS OWN IDENTITY (UX round 2, U6). It used to carry
		 * `released`/`aborted` flags, and the resolve arm read them to decide
		 * discard-versus-keep; that pair went away with the change that made a
		 * release ABANDON the attempt (nulling the ref) instead of marking it, so
		 * what is left is the one fact the settle path needs: when the take began.
		 */
		const takeSeconds = useRef(new WeakMap<Blob, number>());
		const {
			active: inlineTarget,
			owner: inlineOwner,
			append: appendInline,
		} = inline;
		const replyTakes = useRef(
			new WeakMap<Blob, NonNullable<typeof inlineTarget>>(),
		);
		type RecordingAttempt = {
			startedAt: number | null;
			seconds?: number;
			target?: typeof inlineTarget;
		};
		const recordingAttemptRef = useRef<RecordingAttempt | null>(null);
		/**
		 * The minimum take, in milliseconds: below it the capture is the tail of a
		 * press that was never speech (a right-Option tap used as a modifier, a
		 * hold released before the recorder came up). Discarded AFTER the fact,
		 * which is the whole point: the 1000 ms hold timer this replaces paid for
		 * the same protection with a one-second delay on every real recording.
		 */
		const MIN_DICTATION_CLIP_MS = 250;

		/*
		 * The take's own broadcast, in two directions: the shared manager's presence
		 * set (the Escape ladder's rung 4 reads it from the page above) and the
		 * host's callback (the mini frame's own blur/Esc guards defer to a live
		 * take). The callback rides a ref so an inline host closure cannot re-run
		 * this effect; the ref assignment is declared FIRST, so it is current before
		 * the effect below runs on the same commit.
		 */
		const onDictationStateChangeRef = useRef(onDictationStateChange);
		useEffect(() => {
			onDictationStateChangeRef.current = onDictationStateChange;
		});
		/**
		 * THE PRESENCE COVERS THE PRESS, THE CALLBACK COVERS THE TAKE (UX round
		 * 1, U1). The Escape ladder's rung 4 reads this set at KEY TIME, and
		 * during the acknowledgment window Escape must settle the PENDING START
		 * rather than kill the turn - the user who presses Esc while the mic is
		 * being acquired is cancelling that press, never the run. A presence
		 * that only counted `isRecording` left that window answering the turn's
		 * question instead (the keyboard listener below carries the other half).
		 *
		 * TWO EFFECTS, NOT ONE (remediation round 1). The presence is about the
		 * GESTURE and the host callback is about the TAKE - its consumers read it
		 * as "a take is live" (the mini frame prints its recording sentence from
		 * it, and would print "Recording" while the microphone is still being
		 * acquired). Held in one effect, the press's own flip would re-run the
		 * body and hand the host a second `false` edge before the `true`.
		 */
		useEffect(() => {
			setDictationActive(speechRegistrationId, isRecording || isPreparing);
			return () => setDictationActive(speechRegistrationId, false);
		}, [speechRegistrationId, isRecording, isPreparing]);
		useEffect(() => {
			onDictationStateChangeRef.current?.(isRecording);
		}, [isRecording]);
		useEffect(() => {
			if (!isRecording || isPaused) return;
			let lastSeconds = Math.floor(
				(longDictationRef.current?.getElapsedMs() ?? 0) / 1000,
			);
			setDictationElapsedSeconds(lastSeconds);
			const timer = window.setInterval(() => {
				const next = Math.floor(
					(longDictationRef.current?.getElapsedMs() ?? 0) / 1000,
				);
				if (next !== lastSeconds) {
					lastSeconds = next;
					setDictationElapsedSeconds(next);
				}
			}, 250);
			return () => window.clearInterval(timer);
		}, [isRecording, isPaused]);
		useEffect(() => {
			if (newMessage.length === 0) {
				setLocalHasDictatedDraft(false);
				setLongTranscriptCollapsed(true);
				if (!isRecording) {
					setDictationSilenceSkippedSecs(0);
				}
			} else if (!shouldCollapseLongTranscript(newMessage, hasDictatedDraft)) {
				setLongTranscriptCollapsed(true);
			}
		}, [newMessage, hasDictatedDraft, isRecording]);
		const prevDictationConversationIdRef = useRef(conversationId);
		useEffect(() => {
			if (prevDictationConversationIdRef.current === conversationId) return;
			prevDictationConversationIdRef.current = conversationId;
			setLocalHasDictatedDraft(false);
			setLongTranscriptCollapsed(true);
			if (!isRecording) {
				setDictationSilenceSkippedSecs(0);
			}
		}, [conversationId, isRecording]);

		const completeLongTakeRef = useRef<
			(
				controller: LongDictationController,
				outcome: LongDictationFinishResult,
				target: typeof inlineTarget,
			) => void
		>(() => {});
		const failLongTakeRef = useRef<
			(controller: LongDictationController, error: unknown) => void
		>(() => {});

		/**
		 * Stop the take the current attempt owns, keeping it only when it is long
		 * enough to hold words and was not aborted. The discard arm reuses the
		 * cancel path's own cleanup (tracks stopped, session cancelled, no blob),
		 * so a discarded take never reaches the transcription request.
		 */
		const settleRecordingAttempt = useCallback(
			(reason: "release" | "abort") => {
				/*
				 * A settle ends the PREPARING window too: the attempt can be
				 * released inside `getUserMedia` (a hold shorter than the
				 * acquisition), aborted, or run a live take - in every one of those
				 * the acknowledgment must not outlive the attempt it belongs to.
				 */
				setIsPreparing(false);
				const controller = longDictationRef.current;
				const finishingController = finishingLongDictationRef.current;
				const recorder = mediaRecorderRef.current;
				if (!controller && !finishingController && !recorder) return;
				if (!controller && finishingController) {
					if (reason === "abort") {
						finishingLongDictationRef.current = null;
						recordingStreamRef.current = null;
						setIsRecording(false);
						setIsPaused(false);
						setFinishingTake(false);
						setIsTranscribingOwn(false);
						setDictationElapsedSeconds(0);
						setDictationSilenceSkippedSecs(0);
						setAudioBlob(null);
						audioChunksRef.current = [];
						const discarded = dictatedSendRef.current?.intentId;
						dictatedSendRef.current = null;
						if (discarded) dictatedSends.end(discarded);
						setSendRecordingPhase((phase) =>
							sendRecordingNext(phase, { type: "discarded" }),
						);
						void finishingController.discard();
					}
					return;
				}
				const attempt = recordingAttemptRef.current;
				const startedAt = attempt?.startedAt ?? null;
				const elapsed = controller
					? controller.getElapsedMs()
					: startedAt === null
						? Number.POSITIVE_INFINITY
						: performance.now() - startedAt;
				// Stop time, not the later blob callback or upload completion. This
				// is a fallback estimate only; core prefers provider metering.
				if (attempt && Number.isFinite(elapsed) && elapsed > 0)
					attempt.seconds = elapsed / 1000;
				recordingAttemptRef.current = null;
				/*
				 * A SECOND SETTLE IS A NO-OP (review round 1, m1). One press can reach here
				 * twice inside one dispatch - the manager's abort and this composer's own
				 * Enter/Escape listener both answer the same key, and the listener's
				 * closure still reads the pre-press `isRecording` - and `stop()` on an
				 * already-inactive recorder throws `InvalidStateError` out of a window
				 * listener. There is nothing left to stop or discard, so only the state
				 * flag is settled.
				 */
				if (controller) {
					const controllerState = controller.getState();
					if (controllerState !== "recording" && controllerState !== "paused") {
						setIsRecording(false);
						setIsPaused(false);
						return;
					}
					const tooShort =
						elapsed < MIN_DICTATION_CLIP_MS &&
						controller.getStats().chunksUploaded === 0 &&
						controllerState !== "paused";
					longDictationRef.current = null;
					recordingStreamRef.current = null;
					setIsRecording(false);
					setIsPaused(false);
					if (reason === "abort" || tooShort) {
						setDictationElapsedSeconds(0);
						setDictationSilenceSkippedSecs(0);
						setAudioBlob(null);
						audioChunksRef.current = [];
						const discarded = dictatedSendRef.current?.intentId;
						dictatedSendRef.current = null;
						if (discarded) dictatedSends.end(discarded);
						setSendRecordingPhase((phase) =>
							sendRecordingNext(phase, { type: "discarded" }),
						);
						void controller.discard();
						return;
					}
					finishingLongDictationRef.current = controller;
					setFinishingTake(true);
					// Mark transcribing immediately even when `mode === "pending"` (e.g.
					// Confirm during pre-rotation session open) so the composer never
					// flashes idle before `/complete` or single-shot handoff settles.
					setIsTranscribingOwn(true);
					const armed = dictatedSendRef.current?.intentId;
					if (armed) dictatedSends.markTranscribing(armed);
					const targetAtFinish = attempt?.target ?? null;
					void controller
						.finish()
						.then((outcome) => {
							completeLongTakeRef.current(controller, outcome, targetAtFinish);
						})
						.catch((error) => {
							failLongTakeRef.current(controller, error);
						});
					return;
				}
				if (!recorder || recorder.state === "inactive") {
					setIsRecording(false);
					setIsPaused(false);
					return;
				}
				if (reason === "release" && elapsed >= MIN_DICTATION_CLIP_MS)
					setFinishingTake(true);
				if (reason === "abort" || elapsed < MIN_DICTATION_CLIP_MS) {
					recorder.onstop = () => {
						if (recorder.stream) {
							for (const track of recorder.stream.getTracks()) {
								track.stop();
							}
						}
						setAudioBlob(null);
						audioChunksRef.current = [];
						/*
						 * A DISCARDED TAKE ENDS A PENDING "SEND RECORDING" (too short, or
						 * cancelled): no transcription request will ever settle it, so
						 * without this slot B would hold its busy face for good. And since bug
						 * 2 the conversation-wide record has to learn it too, or the origin's
						 * box would show a cap for a send nothing will ever finish.
						 */
						const discarded = dictatedSendRef.current?.intentId;
						dictatedSendRef.current = null;
						if (discarded) dictatedSends.end(discarded);
						setSendRecordingPhase((phase) =>
							sendRecordingNext(phase, { type: "discarded" }),
						);
					};
				}
				recorder.stop();
				setIsRecording(false);
				setIsPaused(false);
			},
			[],
		);

		/**
		 * AN UNMOUNT SETTLES THE PRESS THIS COMPONENT OWNS (round 2 follow-up, M3).
		 * Both the attempt and the recorder live in refs that belong to THIS
		 * component, and no other code path nulls them - so without this cleanup an
		 * unmount inside the acquisition window leaves the ref still pointing at the
		 * attempt, the arriving stream passes the resolve arm's identity check, and a
		 * recorder is created and started (with its state setters called) for a tree
		 * that no longer exists: a live microphone nothing on screen can end. An
		 * unmount mid-take leaves the running recorder behind the same way. Nulling
		 * the attempt ref IS the abandon, and while the take has no recorder yet it is
		 * the only teardown available - the resolve arm's identity check is what then
		 * discards the in-flight stream and stops its tracks. The recorder half reuses
		 * `settleRecordingAttempt`'s abort arm (tracks stopped, blob dropped, no
		 * transcription request), so a discarded take dies here the same way it dies
		 * at Escape. It is an unmount-only effect, and the attempt is null at mount,
		 * so React's StrictMode double-invoke is a no-op.
		 */
		useEffect(() => {
			return () => {
				const hadAttempt = recordingAttemptRef.current !== null;
				/*
				 * The abandon, first: this ref is what the resolve arm's identity check
				 * reads, so it is cleared before any settle can run.
				 */
				recordingAttemptRef.current = null;
				const activeController = longDictationRef.current;
				if (
					activeController &&
					(activeController.getState() === "recording" ||
						activeController.getState() === "paused")
				) {
					settleRecordingAttempt("abort");
					return;
				}
				const finishingController = finishingLongDictationRef.current;
				if (finishingController && !dictatedSendRef.current?.intentId) {
					finishingLongDictationRef.current = null;
					void finishingController.discard();
					return;
				}
				/*
				 * NOT A LIVENESS READING (agent review round 1, minor): nothing nulls
				 * `mediaRecorderRef` when a take settles, so from the first recording
				 * onward it points at a STOPPED recorder on every later unmount, and "is
				 * there a recorder" would be true - and would run a settle for a take that
				 * ended long ago - for the rest of the component's life. Whether a take is
				 * still RUNNING is what this cleanup needs to know, and only the recorder's
				 * own state answers that. The ref is deliberately left in place:
				 * `settleRecordingAttempt` reads it itself.
				 */
				const recorder = mediaRecorderRef.current;
				if (recorder && recorder.state !== "inactive") {
					settleRecordingAttempt("abort");
					return;
				}
				if (hadAttempt) setIsPreparing(false);
			};
		}, [settleRecordingAttempt]);

		/**
		 * The hold contract's stop. The REASON is load-bearing: a release keeps the
		 * take, an abort discards it - and BOTH must end a take whose recorder is
		 * not up yet (the attempt above), which is the release-before-start case the
		 * old shape leaked.
		 */
		const handleStopRecording = useCallback(
			(reason: "release" | "abort" = "release") => {
				const attempt = recordingAttemptRef.current;
				if (!attempt) return;
				if (attempt.startedAt === null) {
					/*
					 * THE WINDOW RE-OPENS (UX round 2, U6). The attempt is ABANDONED, not merely
					 * marked: leaving it in the ref made the next press a silent no-op on a
					 * control that paints at rest - and a press that looks available and does
					 * nothing is worse than one that is refused. Nulling it makes the next press a
					 * fresh attempt (acknowledged again, its own acquisition), while the abandoned
					 * stream is discarded by the identity check in the resolve arm.
					 */
					recordingAttemptRef.current = null;
					/*
					 * THE RELEASE ENDS THE ACKNOWLEDGMENT WINDOW TOO (agent review round 2,
					 * MAJOR 1). This arm returns before `settleRecordingAttempt`, whose
					 * `setIsPreparing(false)` was the only other place the face is cleared - so a
					 * hold released inside the acquisition left the spinner and the caption up for
					 * the whole remaining wait: the very silence this change exists to remove, on
					 * the push-to-talk door. The attempt is NOT settled here, deliberately: its
					 * stream is still in flight and no recorder exists to stop yet, so a settle has
					 * nothing to end - the ref nulled above is what makes the resolve arm's identity
					 * check discard that stream and stop its tracks on the way out (round 2
					 * follow-up, M2: this parenthetical used to claim a null ref would orphan a live
					 * recorder, which is the opposite of what the identity check does). Ending the
					 * face is all this arm owes - the press is over, and the take it was waiting for
					 * is already marked discarded.
					 */
					setIsPreparing(false);
					return;
				}
				settleRecordingAttempt(reason);
			},
			[settleRecordingAttempt],
		);

		// Switching session, entering an Ask or dismissing the chip revokes
		// this take. A late result may never fall through into the ordinary draft.
		const previousTarget = useRef(inlineTarget);
		useLayoutEffect(() => {
			const previous = previousTarget.current;
			previousTarget.current = inlineTarget;
			if (!previous || previous === inlineTarget) return;
			handleStopRecording("abort");
			const finishingController = finishingLongDictationRef.current;
			if (finishingController) {
				finishingLongDictationRef.current = null;
				setFinishingTake(false);
				setIsTranscribingOwn(false);
				void finishingController.discard();
			}
			transcriptionAbortRef.current?.abort();
			setAudioBlob(null);
			setDictationFailure(null);
		}, [inlineTarget, handleStopRecording]);
		const handleStartRecording = useCallback(async () => {
			if (inlineSpeechBlocked || finishingTake) return;
			const target = inlineOwner.current;
			/*
			 * The dictation button's own gate, beside the button's `disabled` and the
			 * manager's own gate: this callback is ALSO the hold contract's `start`, so
			 * it is reachable without the button's `disabled` ever being consulted.
			 *
			 * THE REFUSAL TERM IS LOAD-BEARING (review round 1, MAJOR 2), and it is the
			 * only thing closing the hold path besides `canEnableRecordingFeature`:
			 * that flag is the online chat transcription path (the Radient credential
			 * probe for legacy hosts), which is a
			 * different fact from the composer's refusal. On the `view.missing`
			 * arm, that capability is true for a configured user, so without
			 * `isInputDisabled` a press here would write into a box the app has
			 * just told the user takes nothing.
			 *
			 * `isLoading` is deliberately NOT a term (the operator's report): dictation
			 * is a state of the composer and the composer is writable mid-turn.
			 */
			if (isInputDisabled || !canEnableRecordingFeature) return;
			/*
			 * AND VOICE'S OWN REFUSAL, deliberately SILENT (spec §3): the control says
			 * why in its tooltip, and a toast for a press on a dimmed button is noise.
			 * This is the only guard the hold path reaches, so it is where "voice on"
			 * has to be refused for the keyboard and the push-to-talk chord alike.
			 */
			if (voiceBlocksDictation) return;
			/*
			 * ONE RECORDER AT A TIME (review round 1, M2). Without this, two engagements
			 * inside the `getUserMedia` window - a double-click on the mic, two taps of
			 * the binding - overwrite the pending attempt and leave the FIRST recorder
			 * with nothing pointing at it: depending on resolve order, a live
			 * microphone the UI no longer shows, or a take the hold can no longer end.
			 * ANY outstanding attempt refuses a new start (resolving, or already
			 * recording - the take is the unit, and the release still settles the first
			 * attempt, so a tap-tap ends idle either way).
			 */
			if (recordingAttemptRef.current) return;
			if (navigator?.mediaDevices?.getUserMedia) {
				/*
				 * The attempt is recorded BEFORE the await: a release that lands
				 * inside it must find something to mark, and `startedAt` stays null
				 * until the recorder is actually running - the mark a
				 * release-before-start is read against below.
				 */
				const attempt: RecordingAttempt = { startedAt: null, target };
				recordingAttemptRef.current = attempt;
				/*
				 * THE PRESS'S OWN FRAME. This must stay before the first `await`: the
				 * discrete-event flush commits the acknowledgment in the same frame
				 * the click arrives in, which is the whole fix - the acquisition
				 * wait below stays as long as it is, but it is no longer silent.
				 */
				setIsPreparing(true);
				let granted: MediaStream | undefined;
				try {
					const stream = await navigator.mediaDevices.getUserMedia({
						audio: VOICE_LOCK_AUDIO_CONSTRAINTS,
					});
					/*
					 * THE STREAM BELONGS TO THE PRESS THAT ASKED FOR IT (UX round 2, U6). An
					 * IDENTITY check rather than a flag, for the reason the release arm states: a
					 * release inside the window abandons the attempt, and a flag on the object
					 * cannot tell "my press was released" from "the ref now belongs to somebody
					 * else's press". A stream nothing owns is STOPPED here - an orphan recorder is
					 * a live microphone nothing can end.
					 */
					if (recordingAttemptRef.current !== attempt) {
						for (const track of stream.getTracks()) {
							track.stop();
						}
						return;
					}
					granted = stream;
					recordingStreamRef.current = stream;
					audioChunksRef.current = [];
					const takeOriginId = conversationIdRef.current;
					const controller = new LongDictationController({
						stream,
						transport: createDesktopLongDictationTransport(apiConfig.baseUrl),
						voiceprintActive: getVoiceLockConfig().mode === "voiceprint",
						// Open the chunked session proactively before the first 30 s
						// rotation (or immediately on Pause) so short uninterrupted takes
						// keep the 1-RTT single-shot fast path (with full Voice Lock,
						// #5334 spend attribution, and Send-recording parity).
						sessionOpenStrategy: "pre-rotation",
						chatSessionId: chatDictation?.sessionId,
						resolveChatSessionId: chatDictation?.pendingSession,
						onRecorderChange: (next) => {
							if (next) {
								mediaRecorderRef.current = next;
							}
						},
						onStateChange: (nextState) => {
							if (
								longDictationRef.current !== controller &&
								finishingLongDictationRef.current !== controller
							) {
								return;
							}
							if (nextState === "paused") {
								setIsPaused(true);
								return;
							}
							if (nextState === "recording") {
								setIsPaused(false);
								return;
							}
							if (nextState === "finishing") {
								// Switch UI to transcribing immediately (including on ceiling
								// auto-finish) while retaining `finishingLongDictationRef` so
								// Cancel/Escape and unmount teardown can still call `discard()`.
								if (longDictationRef.current === controller) {
									longDictationRef.current = null;
								}
								finishingLongDictationRef.current = controller;
								recordingStreamRef.current = null;
								setIsRecording(false);
								setIsPaused(false);
								setFinishingTake(true);
								setIsTranscribingOwn(true);
								return;
							}
							if (nextState === "failed") {
								if (longDictationRef.current === controller) {
									longDictationRef.current = null;
									recordingStreamRef.current = null;
									recordingAttemptRef.current = null;
									setIsRecording(false);
									setIsPaused(false);
									setFinishingTake(false);
									setIsTranscribingOwn(false);
								}
							}
						},
						onStatsChange: (stats) => {
							setDictationSilenceSkippedSecs(stats.silenceSkippedSecs);
						},
						onChunkTranscript: (chunkText, stats) => {
							// Intermediate chunks stream progressively into the draft and
							// MUST NEVER trigger an automatic message send.
							setDictationSilenceSkippedSecs(stats.silenceSkippedSecs);
							if (target) {
								if (target === inlineOwner.current) {
									appendInline(target, chunkText);
								}
								return;
							}
							const destination = chatDictation?.sessionId ?? takeOriginId;
							const pending = dictatedSendRef.current;
							const isArmedForOrigin =
								pending !== null &&
								(pending.originId === destination ||
									pending.originId === takeOriginId);
							const alive =
								mountedRef.current &&
								(!pending || conversationIdRef.current === pending.originId);
							if (isArmedForOrigin && pending.intentId && !alive) {
								// Away-delivery path: hold post-press chunks so `deliverAway`
								// verifies the origin draft was unedited and writes + submits
								// atomically without misreading our own chunk append as an edit.
								pending.postPressTranscript = joinTranscript(
									pending.postPressTranscript,
									chunkText,
								);
								pending.awayTranscript = joinTranscript(
									pending.awayTranscript,
									chunkText,
								);
								return;
							}
							if (isArmedForOrigin) {
								const currentBeforeAppend = pending.originId
									? useConversationInputStore
											.getState()
											.getCurrentInput(pending.originId)
									: bufferNow.current;
								if (currentBeforeAppend !== pending.expectedDraft) {
									pending.draftEdited = true;
								} else {
									pending.expectedDraft = joinTranscript(
										pending.expectedDraft,
										chunkText,
									);
									if (pending.intentId) {
										dictatedSends.advanceDraft(
											pending.intentId,
											pending.expectedDraft,
										);
									}
								}
								pending.postPressTranscript = joinTranscript(
									pending.postPressTranscript,
									chunkText,
								);
							}
							if (conversationIdRef.current === destination) {
								sawDictationRef.current = true;
							}
							markDictatedDraft(destination);
							appendTranscriptText(
								chunkText,
								Boolean(chatDictation),
								destination,
							);
						},
						onChunkError: (error) => {
							// If `finish()` is already awaiting uploadChain, `failLongTakeRef`
							// owns teardown and the single failure notification.
							if (finishingLongDictationRef.current === controller) return;
							if (longDictationRef.current === controller) {
								longDictationRef.current = null;
								recordingStreamRef.current = null;
								recordingAttemptRef.current = null;
								setIsRecording(false);
								setIsPaused(false);
								setFinishingTake(false);
								setIsTranscribingOwn(false);
							}
							console.error("Error uploading dictation chunk:", error);
							endDictatedSend();
							showErrorToast(transcriptionFailureMessage(error));
						},
						onAutoFinish: (outcome) => {
							if (longDictationRef.current === controller) {
								longDictationRef.current = null;
								recordingStreamRef.current = null;
								recordingAttemptRef.current = null;
								setIsRecording(false);
								setIsPaused(false);
							}
							if (finishingLongDictationRef.current === controller) {
								finishingLongDictationRef.current = null;
							}
							completeLongTakeRef.current(controller, outcome, target);
						},
						onAutoFinishError: (error) => {
							if (longDictationRef.current === controller) {
								longDictationRef.current = null;
								recordingStreamRef.current = null;
								recordingAttemptRef.current = null;
								setIsRecording(false);
								setIsPaused(false);
							}
							if (finishingLongDictationRef.current === controller) {
								finishingLongDictationRef.current = null;
							}
							failLongTakeRef.current(controller, error);
						},
					});
					longDictationRef.current = controller;
					controller.start();
					/* `attempt` is this press's own object, still the ref's (the identity check above). */
					attempt.startedAt = performance.now();
					/*
					 * One commit, both flags: the acknowledgment is replaced by the
					 * recording state, never shown beside it.
					 */
					setIsPreparing(false);
					/*
					 * A TAKE THAT LANDS WHILE A TURN IS RUNNING IS KEPT, and that is a decision
					 * rather than an oversight (UX round 2, U7). The alternative - discarding it
					 * because the turn went busy inside the window - would throw away speech the
					 * user asked for, and it would contradict the doctrine this composer already
					 * keeps: dictation is a state OF this box, the box stays writable mid-turn,
					 * and a mid-turn message rides the steer path. So the lane appears, Confirm
					 * and Cancel are the doors, and the acknowledgment is not silently replaced by
					 * silence. Pinned by `shared-composer.test.mjs`'s busy-transition case.
					 */
					setIsRecording(true);
					setIsPaused(false);
					setDictationElapsedSeconds(0);
					setDictationSilenceSkippedSecs(0);
					setAudioBlob(null); // Clear previous blob
					/*
					 * NOTHING TO SETTLE HERE ANY MORE (UX round 2, U6). The only path that
					 * abandons an attempt is the release arm, and it nulls the ref - so a stream
					 * whose press was released never reaches this line; it is stopped by the
					 * identity check above. The flag-and-settle pair this replaces became
					 * unreachable the moment the ref started being nulled.
					 */
				} catch (err) {
					// Construction or start() can fail AFTER permission was granted.
					for (const track of granted?.getTracks() ?? []) track.stop();
					/*
					 * THE SAME OWNERSHIP GUARD AS THE RESOLVE ARM (convergence round
					 * 1, MAJOR). A refusal belongs to the press that asked for it: an
					 * abandoned attempt's `getUserMedia` rejection must not null the
					 * ref its SUCCESSOR put there, or the successor's acknowledgment
					 * vanishes and its own arriving stream is then discarded by the
					 * very identity check that exists to protect it - plus an error
					 * toast about a press the user has already replaced.
					 */
					if (recordingAttemptRef.current !== attempt) return;
					recordingAttemptRef.current = null;
					longDictationRef.current = null;
					recordingStreamRef.current = null;
					setIsPreparing(false);
					setIsPaused(false);
					console.error("Error accessing microphone:", err);
					showErrorToast(
						t(
							"ui.canvas.inline_edit.error_accessing_microphone_please_ensure_microphone_permissions_are_gran",
						),
					);
				}
			} else {
				console.error("This runtime exposes no MediaRecorder");
				/* Not "your browser": this is a desktop app, and the person reading
				   this did not choose a browser and cannot change it. */
				showErrorToast(
					t("ui.canvas.inline_edit.dictation_is_not_available_on_this_device"),
				);
			}
		}, [
			canEnableRecordingFeature,
			isInputDisabled,
			voiceBlocksDictation,
			inlineSpeechBlocked,
			finishingTake,
			inlineOwner,
			appendInline,
			appendTranscriptText,
			chatDictation,
			markDictatedDraft,
		]);

		const handlePauseRecording = useCallback(() => {
			const controller = longDictationRef.current;
			if (!isRecording || !controller || controller.getState() !== "recording")
				return;
			void controller.pause();
		}, [isRecording]);

		const handleResumeRecording = useCallback(() => {
			const controller = longDictationRef.current;
			if (!isRecording || !controller || controller.getState() !== "paused")
				return;
			void controller.resume();
		}, [isRecording]);

		const handleConfirmRecording = useCallback(() => {
			if (!isRecording) return;
			settleRecordingAttempt("release");
		}, [isRecording, settleRecordingAttempt]);

		const handleCancelRecording = useCallback(() => {
			if (!isRecording && !finishingLongDictationRef.current) return;
			settleRecordingAttempt("abort");
		}, [isRecording, settleRecordingAttempt]);

		/*
		 * "SEND RECORDING": stop the take, transcribe it and submit the words as a
		 * message in one press. Only the PRESS lives here - it records the draft the
		 * words will join and releases the take exactly as Confirm does. The send
		 * itself is the effect after `handleSubmit`, because it must run against the
		 * render in which the transcript is in the box, and only after a check that
		 * the box is what the press would have sent.
		 */
		const handleSendRecording = useCallback(() => {
			if (inlineOwner.current || !isRecording || sendRecordingPhase !== "idle")
				return;
			// The same refusals as a plain Send, plus a send of this composer still
			// going out: its clear would park the transcript instead of boxing it.
			if (isInputDisabled || noProvider || noModel || sendBusy) return;
			/*
			 * A RECORDER THAT ALREADY DIED has no `onstop` to come, so entering the
			 * phase would hold slot B and the mic inert until a remount. Settle it as
			 * Insert transcript would and send nothing.
			 */
			if (!isPaused && mediaRecorderRef.current?.state !== "recording") {
				settleRecordingAttempt("release");
				return;
			}
			/*
			 * THE SEND IS BOUND TO THE CONVERSATION, NOT TO THIS MOUNT (bug 2). On an
			 * opted-in host the press registers an intent for `conversationId`; the
			 * transcript then completes THERE whichever composer is mounted when it
			 * lands, which is what stops a session switch from turning the dictated
			 * send into a draft that was never sent.
			 *
			 * A conversation that already holds one refuses this press (no second
			 * intent), because two bursts writing one box would race each other's
			 * joins and the second transcript would have no box left to land in.
			 * `sendBusy` above already covers this composer's own flight; this covers
			 * the other one - a dictation started before a switch and still being
			 * written down when the reader came back.
			 */
			const intentId =
				dictatedAwayDelivery && conversationId
					? dictatedSends.begin(conversationId, {
							draftAtPress: newMessage,
							owner: instanceId.current,
						})
					: null;
			if (dictatedAwayDelivery && intentId === null) return;
			dictatedSendRef.current = {
				draftAtPress: newMessage,
				expectedDraft: newMessage,
				postPressTranscript: "",
				awayTranscript: "",
				draftEdited: false,
				hadTypedDraftAtPress: newMessage.trim().length > 0 && !hasDictatedDraft,
				transcript: null,
				intentId,
				originId: conversationId ?? "",
			};
			setSendRecordingPhase((phase) =>
				sendRecordingNext(phase, { type: "press" }),
			);
			settleRecordingAttempt("release");
		}, [
			isRecording,
			isPaused,
			hasDictatedDraft,
			sendRecordingPhase,
			inlineOwner,
			isInputDisabled,
			noProvider,
			noModel,
			sendBusy,
			newMessage,
			settleRecordingAttempt,
			dictatedAwayDelivery,
			conversationId,
		]);

		useEffect(() => {
			/*
			 * THE WINDOW BEFORE THE RECORDER EXISTS HAS ITS OWN SETTLE KEY (UX round
			 * 1, U1). While `isPreparing`, Escape cancels the pending start; it must
			 * not be inert (the press the user is taking back would otherwise land)
			 * and it must not reach the page's interrupt ladder (the turn is not what
			 * they are cancelling - the presence above is what tells the ladder so).
			 * Enter is deliberately NOT claimed here: there is nothing yet to confirm,
			 * and the box is writable, so Enter stays the draft's key.
			 */
			if (!isRecording && !isPreparing && !finishingTake) return undefined;

			const handleKeyDown = (event: globalThis.KeyboardEvent) => {
				if (isRecording) {
					if (event.key === "Enter") {
						/*
						 * A FOCUSED CLUSTER BUTTON KEEPS ITS OWN ENTER (UX round 1, U2).
						 * Enter on Cancel or Send recording used to be swallowed here and
						 * run Insert transcript instead - the one key press that does the
						 * opposite of the control it is on. The button's native activation
						 * (detail 0, never guarded) is the answer; this window-level
						 * shortcut is for focus anywhere else.
						 */
						const target = event.target;
						if (
							target instanceof Element &&
							target.closest("[data-lo-composer-controls] button")
						)
							return;
						event.preventDefault();
						handleConfirmRecording();
					} else if (event.key === "Escape") {
						event.preventDefault();
						handleCancelRecording();
					}
					return;
				}

				if (finishingTake && !isPreparing) {
					if (event.key !== "Escape" || !finishingLongDictationRef.current) {
						return;
					}
					event.preventDefault();
					handleCancelRecording();
					return;
				}

				if (event.key !== "Escape") return;
				event.preventDefault();
				/*
				 * ABANDON THE ATTEMPT, THEN CLEAR THE FACE. `handleStopRecording`
				 * nulls the ref for an attempt whose recorder is not up yet; the
				 * resolving arm then discards that acquisition by IDENTITY instead of
				 * starting a recorder nothing would settle, and STOPS its tracks on
				 * the way out. The face clears now rather than when the promise lands
				 * so the acknowledgment answers the key in the frame it arrives in: a
				 * cancel that leaves the spinner running for another 800 ms reads as
				 * a key that did not work.
				 *
				 * Nulling the ref here is what the acquisition's identity check exists
				 * for - it is the same arm a push-to-talk release takes, and it is why
				 * a cancel is safe to make on a stream that has not arrived yet.
				 */
				handleStopRecording("abort");
				setIsPreparing(false);
			};

			window.addEventListener("keydown", handleKeyDown);

			return () => {
				window.removeEventListener("keydown", handleKeyDown);
			};
		}, [
			isRecording,
			isPreparing,
			finishingTake,
			handleConfirmRecording,
			handleCancelRecording,
			handleStopRecording,
		]);

		/*
		 * The press of "Send recording" ends WITHOUT a send: stable (a ref and a
		 * setState), so `handleSendAudio`'s dependencies are unchanged.
		 */
		const endDictatedSend = useCallback(() => {
			if (!dictatedSendRef.current) return;
			const { intentId } = dictatedSendRef.current;
			dictatedSendRef.current = null;
			if (intentId) dictatedSends.end(intentId);
			setSendRecordingPhase((phase) =>
				sendRecordingNext(phase, { type: "transcript", usable: false }),
			);
		}, []);

		/*
		 * ONE TAKE, TRANSCRIBED (bug 2's refactor of `handleSendAudio`). The bytes are
		 * the parameter rather than `audioBlob` state because one caller now has no
		 * state to hand over: an `onstop` delivered after the panel was replaced calls
		 * this directly with the blob it just built (see the recorder's `onstop`).
		 *
		 * Everything else is the path it always was - one burst at a time, bounded,
		 * the words appended to the box on a live composer, `ready-to-submit` deciding
		 * the send - plus the one branch that sends the words HOME when this composer
		 * is no longer the one holding the conversation.
		 */
		const transcribeTake = useCallback(
			async (take: Blob) => {
				const target = replyTakes.current.get(take);
				if (target && target !== inlineOwner.current) return;
				/*
				 * ONE BURST AT A TIME, bounded to this component (#1087 review round 1,
				 * F4). Starting another send supersedes the previous controller so a
				 * stale burst cannot keep issuing requests; unmount aborts too - unless a
				 * dictated send is armed, which is the one case that must outlive it.
				 */
				transcriptionAbortRef.current?.abort();
				const controller = new AbortController();
				transcriptionAbortRef.current = controller;
				/* The armed press is on the wire: the origin's busy face starts here. */
				const armed = dictatedSendRef.current?.intentId;
				if (armed) dictatedSends.markTranscribing(armed);

				try {
					setIsTranscribingOwn(true);
					const owner =
						chatDictation?.sessionId ??
						chatDictation?.pendingSession?.(controller.signal);
					const sessionId = owner instanceof Promise ? await owner : owner;
					const response = await TranscriptionApi.createTranscriptionWithRetry(
						apiConfig.baseUrl,
						{
							composer: true,
							...(chatDictation
								? {
										sessionId,
										audioDurationS: takeSeconds.current.get(take),
									}
								: {}),
							file: new File([take], "recording.webm", {
								type: "audio/webm",
							}),
						},
						{
							signal: controller.signal,
							/*
							 * THE RETRY IS WRITTEN DOWN WHERE SUPPORT LOOKS (#1087). The app's
							 * own log is the artifact support asks for, and "the hop was tried
							 * three times" is the one fact that separates a transient fault
							 * from a refusal when the two wear the same sentence.
							 */
							onRetry: ({ attempt, total, delayMs, error }) => {
								console.warn(
									`Transcription attempt ${attempt}/${total} failed with a transient upstream fault; retrying in ${delayMs} ms.`,
									error,
								);
							},
						},
					);
					// Even a successful take with no words may be priced. Publish before
					// branching on Voice Lock verdict or dispatching an armed Send Recording
					// (including after navigation) so matched and no_target_speech takes
					// preserve #5334 dictation attribution.
					if (response.result && !sessionId)
						chatDictation?.record?.(response.result);
					if (
						controller.signal.aborted ||
						(target && target !== inlineOwner.current)
					) {
						endDictatedSend();
						return;
					}
					if (!hasHydratedVoiceLockConfig()) {
						await refreshPushToTalkBinding();
						if (
							controller.signal.aborted ||
							(target && target !== inlineOwner.current)
						) {
							endDictatedSend();
							return;
						}
					}
					const verdict = evaluateTranscriptionVoiceLock(
						response.result,
						getVoiceLockConfig(),
						"attended_composer",
					);
					if (verdict.kind === "reject") {
						const armedElsewhere = dictatedSendRef.current;
						if (
							armedElsewhere?.intentId &&
							(!mountedRef.current ||
								conversationIdRef.current !== armedElsewhere.originId)
						) {
							dictatedSends.failAway(armedElsewhere.intentId, "transcription");
							return;
						}
						endDictatedSend();
						setVoiceLockNotice(null);
						setDictationFailure(null);
						setAudioBlob(null);
						showErrorToast(verdict.message);
						return;
					}
					if (verdict.kind === "insert") {
						const newText = verdict.text;
						if (target) {
							if (
								verdict.draftOnly &&
								(!mountedRef.current || target !== inlineOwner.current)
							) {
								setDictationFailure(null);
								setAudioBlob(null);
								return;
							}
							if (verdict.degradedWarning !== null) {
								setVoiceLockNotice({
									kind: "warning",
									message: verdict.degradedWarning,
								});
								showWarningToast(verdict.degradedWarning);
								setDictationFailure(null);
								setAudioBlob(null);
								setIsTranscribingOwn(false);
								const painted = await waitForWarningPaint(controller.signal);
								if (
									!painted ||
									controller.signal.aborted ||
									!mountedRef.current ||
									target !== inlineOwner.current
								) {
									return;
								}
								appendInline(target, newText);
								return;
							}
							if (verdict.hint !== null) {
								setVoiceLockNotice({ kind: "info", message: verdict.hint });
							} else {
								setVoiceLockNotice(null);
							}
							appendInline(target, newText);
							setDictationFailure(null);
							setAudioBlob(null);
							return;
						}
						const destination = sessionId ?? conversationId;
						const pending = dictatedSendRef.current;
						/*
						 * IS THIS MOUNT STILL THE ONE HOLDING THE CONVERSATION? (bug 2) Two facts,
						 * because two things can have replaced it: the panel was unmounted with the
						 * switch, or this composer was re-pointed at another conversation. Either
						 * way the words belong to `pending.originId` and nowhere else.
						 */
						const alive =
							mountedRef.current &&
							(!pending || conversationIdRef.current === pending.originId);
						if (!alive && pending?.intentId) {
							// Degraded unfiltered dictation must never auto-deliver unattended
							// across a conversation switch (RFC §10.1).
							if (verdict.draftOnly) {
								dictatedSends.failAway(pending.intentId, "transcription");
								return;
							}
							/*
							 * THE SEND GOES HOME (the operator's report, bug 2). No append to any box
							 * from here: `deliverAway` writes the words into the ORIGIN's draft first
							 * and then asks that origin's registered sender to post them, so a failure
							 * at any point leaves them in the draft the user will come back to.
							 *
							 * The mode is frozen HERE, at the landing, because this is the last moment
							 * this composer knows whether the box was dictated only or dictated on top
							 * of typed text; the sender is another instance's closure and its own flags
							 * describe a different box.
							 */
							void dictatedSends.deliverAway(
								pending.intentId,
								newText,
								sawTypingRef.current || pending.draftAtPress.trim()
									? "mixed"
									: "dictated",
							);
							return;
						}
						if (verdict.draftOnly) {
							// A short fallback has no warning to paint, but it is still
							// unverified. Cancel one-press Send and require the same live draft.
							endDictatedSend();
							if (
								!mountedRef.current ||
								conversationIdRef.current !== destination
							) {
								setDictationFailure(null);
								setAudioBlob(null);
								return;
							}
						}
						if (verdict.degradedWarning !== null) {
							setVoiceLockNotice({
								kind: "warning",
								message: verdict.degradedWarning,
							});
							showWarningToast(verdict.degradedWarning);
							setDictationFailure(null);
							setAudioBlob(null);
							setIsTranscribingOwn(false);
							const painted = await waitForWarningPaint(controller.signal);
							if (
								!painted ||
								controller.signal.aborted ||
								!mountedRef.current ||
								conversationIdRef.current !== destination
							) {
								return;
							}
							sawDictationRef.current = true;
							markDictatedDraft(destination);
							appendTranscriptText(
								newText,
								Boolean(chatDictation),
								destination,
							);
							return;
						}
						if (conversationIdRef.current === destination) {
							sawDictationRef.current = true;
						}
						markDictatedDraft(destination);
						if (verdict.hint !== null) {
							setVoiceLockNotice({ kind: "info", message: verdict.hint });
						} else {
							setVoiceLockNotice(null);
						}
						/*
						 * NOT `setNewMessage(newMessage + newText)`: that write reads a box
						 * captured before the press, so a transcript landing between a send's
						 * press and its clear was appended against a stale value - and the
						 * clear then either took the fresh words back or resurrected the sent
						 * text beside them. `appendTranscriptText` carries the wait that makes
						 * the two writes one (its contract is in `use-message-input`).
						 */
						// A first Send can promote this draft while the upload waits.
						// Follow only its resolved session, never the active pane.
						appendTranscriptText(newText, Boolean(chatDictation), destination);
						if (!verdict.draftOnly && dictatedSendRef.current) {
							// The words are in (or parked for a send's clear); the check
							// effect below decides whether the box is exactly what the press
							// would have sent.
							dictatedSendRef.current.transcript = newText;
							setSendRecordingPhase((phase) =>
								sendRecordingNext(phase, { type: "transcript", usable: true }),
							);
						}
					} else {
						/*
						 * A SUCCESSFUL, EMPTY TRANSCRIPT (including Voice Lock
						 * `no_target_speech` and `insufficient_audio`) IS SAID OUT LOUD as
						 * a quiet info hint, never an error toast.
						 */
						const armedElsewhere = dictatedSendRef.current;
						if (
							armedElsewhere?.intentId &&
							(!mountedRef.current ||
								conversationIdRef.current !== armedElsewhere.originId)
						) {
							dictatedSends.failAway(armedElsewhere.intentId, "transcription");
							return;
						}
						setVoiceLockNotice(null);
						showInfoToast(verdict.hint);
						endDictatedSend();
					}
					// The take landed: nothing is left to offer back.
					setDictationFailure(null);
					setAudioBlob(null); // Clear the blob after sending
				} catch (error) {
					/*
					 * AN ABORTED BURST IS NOT A FAILURE TO REPORT. The surface that owned it
					 * is gone, or a newer take replaced it; a toast about a request nobody is
					 * waiting for would outlive the state it describes.
					 */
					if (controller.signal.aborted) {
						endDictatedSend();
						return;
					}
					// The raw server message stays on the console; the reader gets the
					// sentence `retakeOfferFor` chose, because "please try again" cannot
					// fix an account with no credits or a refused sign-in.
					console.error("Error transcribing audio:", error);
					/*
					 * WHAT THE FAILURE LEAVES BEHIND IS ONE DECISION (`retakeOfferFor`).
					 *
					 * The row exists where an action on the kept bytes exists: the transient
					 * class where sending them again can help (#1087), an over-sized take the
					 * app's own plane refused before sending (HTTP 413), and a request the
					 * server rejected outright (HTTP 422). Only the first of those carries
					 * Retry; all three carry Discard, because a recording a person can neither
					 * send nor throw away is state they cannot leave.
					 *
					 * THE ROW SPEAKS FOR ITSELF (design round 1, D1/D2). Where it exists it also
					 * carries the sentence, and the toast is withheld: the row is the one
					 * surface with the controls, and two copies of the same sentence eleven
					 * pixels apart - the louder one without them, over the composer's own mic
					 * and send - was the duplication that round deleted. Everything else is a
					 * refusal (402/401/403, the credit families, the desktop plane's pairing
					 * codes), which keeps the toast and gets no row: a control beside a decision
					 * that reproduces it is the "try again" lie this copy exists to delete.
					 */
					// A failed transcription sends NOTHING: the press ends here, the typed
					// draft is untouched, and the kept take (if any) is offered back by the
					// row below - a retry appends to the box and never auto-sends.
					/*
					 * AWAY, THERE IS NO ROW TO OFFER THE TAKE BACK (bug 2): the composer that
					 * held it is gone, so the recording is genuinely lost and the sentence says
					 * so instead of offering a Retry over bytes nothing has. Skip the toast this
					 * path would otherwise raise - the refusal record carries the sentence to
					 * the origin's own notice, and two copies for one failure is the duplication
					 * design round 1 (D1/D2) deleted.
					 */
					const failedAway = dictatedSendRef.current;
					if (
						failedAway?.intentId &&
						(!mountedRef.current ||
							conversationIdRef.current !== failedAway.originId)
					) {
						dictatedSends.failAway(failedAway.intentId, "transcription");
						return;
					}
					endDictatedSend();
					const offer = retakeOfferFor(error);
					setDictationFailure(
						offer.keepRow
							? { message: offer.message, retry: offer.retry }
							: null,
					);
					if (!offer.keepRow) {
						showErrorToast(offer.message);
						/*
						 * THE BYTES GO WITH THE ROW. With no row there is no control that can
						 * reach this recording - the send effect fires on a (blob, nudge) pair,
						 * and the nudge only exists behind the row's Retry - so holding it would
						 * pin several megabytes of a take nobody can send until the composer
						 * remounts. Dropping it changes nothing a person can do and gives the
						 * memory back; the refusal's sentence still reaches them through the
						 * toast.
						 */
						setAudioBlob(null);
					}
				} finally {
					if (transcriptionAbortRef.current === controller) {
						setIsTranscribingOwn(false);
					}
				}
			},
			[
				appendTranscriptText,
				endDictatedSend,
				chatDictation,
				conversationId,
				inlineOwner,
				appendInline,
				markDictatedDraft,
			],
		);
		/*
		 * THE RECORDER'S DOOR TO THE TAKE (bug 2's shape (c)). An `onstop` can fire after
		 * this tree is gone, so it cannot go through `audioBlob` state or the effect
		 * that spends it; it calls the transcription itself, through a ref that always
		 * holds this render's closure.
		 */
		transcribeTakeRef.current = (take: Blob) => {
			void transcribeTake(take);
		};
		completeLongTakeRef.current = (controller, outcome, target) => {
			if (finishingLongDictationRef.current === controller) {
				finishingLongDictationRef.current = null;
			}
			setFinishingTake(false);
			if (outcome.mode === "cancelled") {
				setIsTranscribingOwn(false);
				endDictatedSend();
				return;
			}
			if (outcome.mode === "single-shot") {
				const completeAudioBlob = outcome.blob;
				if (target) replyTakes.current.set(completeAudioBlob, target);
				if (outcome.durationSecs > 0) {
					takeSeconds.current.set(completeAudioBlob, outcome.durationSecs);
				}
				// A new take supersedes any offer to resend the last one or prior Voice Lock hint.
				setDictationFailure(null);
				setVoiceLockNotice(null);
				if (dictatedSendRef.current?.intentId && !mountedRef.current) {
					audioChunksRef.current = [];
					transcribeTakeRef.current(completeAudioBlob);
					return;
				}
				if (target === inlineOwner.current) {
					setAudioBlob(completeAudioBlob);
				} else {
					setIsTranscribingOwn(false);
				}
				return;
			}
			// Chunked session completed cleanly: progressive chunks + trailing flush
			// already landed in the draft via `onChunkTranscript` (or buffered in
			// `pending.awayTranscript` when the user switched away after "Send recording").
			setIsTranscribingOwn(false);
			setDictationFailure(null);
			setVoiceLockNotice(null);
			setDictationSilenceSkippedSecs(outcome.stats.silenceSkippedSecs);
			if (
				!chatDictation?.sessionId &&
				(outcome.complete.spend || outcome.complete.stt_receipt_id)
			) {
				chatDictation?.record?.({
					text: outcome.transcript,
					provider: "radient",
					status: outcome.complete.state,
					spend: outcome.complete.spend,
					stt_receipt_id: outcome.complete.stt_receipt_id,
				} as RadientTranscriptionResponseData);
			}
			const pending = dictatedSendRef.current;
			const alive =
				mountedRef.current &&
				(!pending || conversationIdRef.current === pending.originId);
			if (!outcome.transcript.trim()) {
				if (pending?.intentId && !alive) {
					dictatedSendRef.current = null;
					dictatedSends.failAway(pending.intentId, "transcription");
					return;
				}
				showInfoToast(emptyTranscriptionMessage());
				endDictatedSend();
				return;
			}
			if (pending) {
				if (pending.intentId && !alive) {
					dictatedSendRef.current = null;
					void dictatedSends.deliverAway(
						pending.intentId,
						pending.awayTranscript,
						sawTypingRef.current || pending.hadTypedDraftAtPress
							? "mixed"
							: "dictated",
					);
					return;
				}
				pending.transcript = pending.postPressTranscript;
				setSendRecordingPhase((phase) =>
					sendRecordingNext(phase, { type: "transcript", usable: true }),
				);
			}
		};
		failLongTakeRef.current = (controller, error) => {
			if (finishingLongDictationRef.current === controller) {
				finishingLongDictationRef.current = null;
			}
			setFinishingTake(false);
			setIsTranscribingOwn(false);
			console.error("Error completing long dictation session:", error);
			const failedAway = dictatedSendRef.current;
			if (
				failedAway?.intentId &&
				(!mountedRef.current ||
					conversationIdRef.current !== failedAway.originId)
			) {
				if (failedAway.awayTranscript && failedAway.originId) {
					const box = useConversationInputStore.getState();
					box.setComposerText(
						failedAway.originId,
						joinTranscript(
							box.getCurrentInput(failedAway.originId),
							failedAway.awayTranscript,
						),
					);
					box.setHasDictatedDraft(failedAway.originId, true);
				}
				dictatedSendRef.current = null;
				dictatedSends.failAway(failedAway.intentId, "transcription");
				return;
			}
			endDictatedSend();
			showErrorToast(transcriptionFailureMessage(error));
		};
		const handleSendAudio = useCallback(() => {
			if (!audioBlob) return;
			void transcribeTake(audioBlob);
		}, [audioBlob, transcribeTake]);

		/**
		 * Send the kept take again.
		 *
		 * The bump is what re-arms the auto-send effect below, so a retry rides the
		 * same path the first attempt took - one owner of "a take is being sent"
		 * (`isTranscribing`), one place that retires it. The offer is withdrawn in the
		 * same commit, so a second press cannot queue a send nothing asked for.
		 */
		const retryDictation = useCallback(() => {
			setDictationFailure(null);
			setDictationRetry((attempt) => attempt + 1);
		}, []);

		/**
		 * Throw the kept take away.
		 *
		 * The other half of the offer: a recording the user has decided not to send
		 * should not sit in state until the composer remounts. Both writes land in one
		 * commit, so the row and the bytes it describes leave together - and a retry
		 * in flight cannot resurrect the take, because `dictationRetry` is untouched and
		 * the send effect keys on the blob that is now gone.
		 *
		 * FOCUS GOES BACK TO THE BOX, synchronously and before the row unmounts: the
		 * Discard control is the focused element and it is about to disappear, which
		 * would otherwise drop focus to the document body - a keyboard user's next Tab
		 * would start from the top of the page instead of the composer they were in.
		 */
		const discardDictation = useCallback(() => {
			setDictationFailure(null);
			setAudioBlob(null);
			textareaRef.current?.focus();
		}, [textareaRef]);

		/*
		 * One effect owns every attempt. `dictationRetry` is a TRIGGER rather than an
		 * input - it exists so the kept take can be sent again without a second send
		 * path - and the ref above is what keeps the callback's identity churn from
		 * being a second trigger: the send fires once per (blob, nudge) pair.
		 */
		useEffect(() => {
			if (!audioBlob) {
				sentTakeRef.current = null;
				return;
			}
			if (
				sentTakeRef.current?.blob === audioBlob &&
				sentTakeRef.current.attempt === dictationRetry
			) {
				return;
			}
			sentTakeRef.current = { blob: audioBlob, attempt: dictationRetry };
			handleSendAudio();
		}, [audioBlob, dictationRetry, handleSendAudio]);

		/*
		 * THE DICTATION CHORD ASKS THE BOX TO BE ON SCREEN (agent review round 1,
		 * MINOR-1). The push-to-talk binding is a WINDOW-level hold, and its only
		 * feedback — the recording state, the confirm control — renders inside this
		 * composer. On the projects page the strip's box starts BELOW THE FOLD by
		 * design, so a chord held at the top of the page used to start a take whose
		 * whole UI was off screen and whose transcript landed with no visible
		 * hand-off — the landing state of the page, not a stray corner.
		 *
		 * THE CHORD IS GATED, NOT CHASED. The rejected alternative was to scroll the
		 * strip into view when the chord engages; the binding is GLOBAL, so its
		 * target box may not be what the user means, and moving the page on a hold
		 * would drag the reader exactly where this page must not (the operator's
		 * report). Refusing the hold leaves the reader still, and every door the
		 * user's own gesture opens (a click, the row's Message action) focuses as it
		 * did before.
		 *
		 * IT FAILS OPEN. The ref starts `true` and only an IntersectionObserver
		 * report can turn it off; where no observer exists, or where one exists but
		 * cannot observe (jsdom harnesses stub IO as a no-op class — and some do not
		 * define it at all), nothing is ever reported and the chord keeps the answer
		 * it always had, so no host loses dictation to a rig that cannot observe.
		 */
		const boxOnScreenRef = useRef(true);
		useEffect(() => {
			if (typeof IntersectionObserver === "undefined") return;
			const box = textareaRef.current;
			if (box === null) return;
			const observer = new IntersectionObserver((entries) => {
				const entry = entries[entries.length - 1];
				if (entry !== undefined) {
					boxOnScreenRef.current = entry.isIntersecting;
				}
			});
			observer.observe(box);
			return () => observer.disconnect();
		}, [textareaRef]);

		// Register with speech-to-text manager
		useSpeechToTextManager(
			speechRegistrationId,
			SpeechToTextPriority.MESSAGE_INPUT,
			{ start: handleStartRecording, stop: handleStopRecording },
			/*
			 * THE GATE IS THE COMPOSER'S OWN STATE, NOT THE TURN (the operator's
			 * report). `isLoading` sat here too, and it closed dictation for the whole
			 * admit-to-first-answer window while the box itself stayed writable - the
			 * contradiction at the heart of the report. The composer being writable is
			 * `!isInputDisabled` (the same fact the refusal carries), and a send in
			 * flight does not make this box unwritable: a mid-turn message rides the
			 * existing steer path. The on-screen term is the observer above — the
			 * hold's feedback renders HERE, so a box the reader cannot see must not
			 * answer the chord; it fails open (see there).
			 */
			() =>
				Boolean(
					!isInputDisabled &&
						!isRecording &&
						!isTranscribing &&
						!inlineSpeechBlocked &&
						canEnableRecordingFeature &&
						!voiceBlocksDictation &&
						boxOnScreenRef.current,
				),
			() => textareaRef.current === document.activeElement,
		);

		/**
		 * The form's submit, as a function of nothing but the box.
		 *
		 * `dictated` is the "Send recording" caller: the words in the box came from a
		 * microphone and the user has not read them, so the three doors that turn a
		 * draft into something OTHER than a plain message are closed to it - a
		 * transcript that begins with a slash must not run a command, an open
		 * credential capture must not mint a span, and text that looks like a secret
		 * must not skip the confirm that the typed path raises. In each case nothing
		 * is sent and the words stay in the box for review. Returns whether the
		 * submit path was entered.
		 */
		const runSubmit = (dictated = false): boolean => {
			/*
			 * THE REFUSAL COMES FIRST HERE TOO (review round 1, MAJOR 2), and this is
			 * the guard the `readOnly` attribute cannot supply: `handleSubmit` is the
			 * FORM's submit, so it is reachable by a press on a `type="submit"`
			 * control as well as by Enter, and a press has no keydown to refuse. The
			 * button beside the box carries the same predicate now, so today this is
			 * the second of two - and it is the one that holds if a future control
			 * submits this form.
			 */
			if (isInputDisabled) return false;
			// One more way in: nothing connected means no send, whichever control asked.
			if (noProvider) return false;
			/*
			 * AND THE SAME RULE ONE STEP PAST IT: a provider this app cannot name a model
			 * for cannot answer either, so a press that reaches here is refused and
			 * explained rather than sent (UX round 5, U21).
			 */
			if (noModel) {
				explainRefusedSend();
				return false;
			}
			if (inline.active) {
				if (!dictated) void inline.submit();
				return !dictated;
			}
			// v1 cloud sessions are text-only (RFC §7.3 images.unsupported).
			if (cloudImagesReason) return false;
			if (!newMessage.trim() && attachments.length === 0) return false;
			/*
			 * THE CAPTURE IS ASKED FIRST, exactly as the key handler asks it, so the
			 * button and the key cannot disagree about an open masked span (design
			 * round 1, D1; QA round 1, Q4). `submitCapture` mints a non-empty span
			 * and returns `true`; it returns `false` for an empty one, which then
			 * takes the planner below to the picker — the same two outcomes Enter
			 * has, by construction, because it is the same function.
			 */
			if (dictated && isTyping(capture)) return false;
			/*
			 * AN APPROVAL GATE IS ANSWERED BY THIS SAME PRESS (agent review round 1,
			 * M1): `chat-page.tsx` takes the sent text of a pending gate through
			 * `approvalAnswerValue`, where "yes", "ok" or "1" is an approval. Words from
			 * a microphone the user has not read must never be one - a stray "ok" from
			 * the room would approve a tool action - so a transcript that WOULD answer
			 * the gate stays in the box for the user to read and send by hand.
			 */
			if (dictated && awaitingAnswer && dictatedWouldAnswerGate(newMessage))
				return false;
			if (submitCapture()) return true;
			/*
			 * The SAME planner the Enter key consults, so the Send button and the
			 * key cannot disagree about whether a draft is a command — and every
			 * non-`send` verdict is applied here, so the message path below is only
			 * ever reached for prose. It does not re-examine the text: that is what
			 * turned `/usage` on line 1 into a command that claimed line 2.
			 */
			const plan = planForDraft(newMessage, caret);
			if (plan.kind !== "send") {
				if (dictated) return false;
				void applyPlan(plan, newMessage, caret);
				return true;
			}
			/*
			 * THE QUEUED SECRET ASK'S CONFIRM, on exactly the line the planner called
			 * prose: the confirm exists for the send this text would make, so it sits at
			 * that decision rather than on every draft. It ARMS rather than refuses --
			 * `Send as message` on the confirm reaches `submitMessage` directly, which is
			 * that press's whole meaning.
			 */
			if (dictated) {
				const typed = stripQuoteMarkers(newMessage, replies).trim();
				if (secretAsk && typed && looksLikeSecret(typed)) return false;
			} else if (guardSecretSend(newMessage)) return true;
			submitMessage();
			return true;
		};
		const handleSubmit = (e: FormEvent) => {
			e.preventDefault();
			runSubmit();
		};
		const runSubmitRef = useRef(runSubmit);
		runSubmitRef.current = runSubmit;

		/*
		 * THE SENDER FOR A DICTATED SEND THIS COMPOSER NO LONGER HOLDS (bug 2).
		 *
		 * WHY IT LIVES HERE RATHER THAN IN `dictated-send.ts`: the send must be the
		 * SAME composition the stay path makes (U3) - the `$skill` expansion through
		 * the seam, the credential rewrite, the staged replies, the wire's `input_mode`
		 * - and copying that into a store would be a second implementation of the
		 * payload that could drift from the one that ships. So this is `onSubmit`,
		 * with the two decisions that belong to the press taken in advance.
		 *
		 * WHAT IS TAKEN IN ADVANCE IS THE REFUSAL SET `runSubmit(true)` would apply,
		 * in its order and with its answers: the box refuses input, nothing is
		 * connected, no model to answer, the words would run as a command, the words
		 * would answer a pending gate, the words look like a secret. Each one is a
		 * reason the user is told, because a dictated send that silently did not happen
		 * is the defect this whole change exists for. Nothing else is re-decided here.
		 *
		 * THE CLOSURE IS THE DEAD INSTANCE'S, and that is the design rather than a
		 * leak: `onSendMessage` is the page's stable `send`, which addresses a
		 * conversation by id, so this closure is still the only route from a replaced
		 * panel to the origin's conversation.
		 */
		const deliverAway = useCallback(
			async (
				text: string,
				options: { inputMode?: "dictated" | "mixed"; originId?: string },
			): Promise<DeliverOutcome> => {
				/*
				 * THE ORIGIN, FROM THE RECORD (bug 2). A composer that was re-pointed at
				 * another conversation still has this entry registered against the one it
				 * pressed in, and its own `conversationId` now names the wrong row - so
				 * every write below names `origin`, never the prop.
				 */
				const origin = options.originId ?? conversationId;
				if (!origin) return "origin-gone";
				/*
				 * A PANE THAT IS STILL OPENING IS NOT A CHAT THAT CANNOT BE REACHED (round-1
				 * finding, UX U2). `isHydrating` is the transcript's own "no page applied
				 * yet" hold - the state the pane paints as "Loading conversation…" - and it
				 * refuses input on this composer for as long as it lasts, so the away delivery
				 * used to answer `unavailable`: "that chat could not take a message", about a
				 * chat the reader had just navigated INTO. Nothing was wrong with the chat; it
				 * was still opening. `not-ready` is the module's existing arm for exactly that
				 * sentence ("that chat is still opening"), which is true, and the words stay in
				 * its draft either way.
				 *
				 * THE TERM IS `isHydrating` ON TOP OF A REFUSAL, not on its own: a pane can be
				 * hydrating while its box still takes a press (measured here - the away send
				 * posts normally), and that path is left exactly as it was. Only a press this
				 * composer would have refused BECAUSE the transcript has not painted yet is
				 * re-worded - which is why `noProvider` is asked separately below: it is a
				 * blocker of its own, and "that chat is still opening" would name a wait
				 * that is not what refused the press (agent review round 2's MINOR).
				 *
				 * WAITING FOR THE READY DELIVERER INSTEAD WAS REJECTED rather than overlooked:
				 * the closure is re-registered every render, so the wait would have to be
				 * bounded by a number nobody has measured (the ledger's own rule: no new
				 * timeout without its distribution), and an unbounded wait holds a delivered
				 * transcript hostage to a pane the reader may never finish opening. The truthful
				 * sentence is the smaller, safer answer.
				 */
				if (isInputDisabled) return isHydrating ? "not-ready" : "unavailable";
				if (noProvider) return "unavailable";
				if (noModel || draftModelUnresolved) return "no-model";
				if (planForDraft(text, text.length).kind !== "send") return "command";
				if (awaitingAnswer && dictatedWouldAnswerGate(text)) return "gate";
				const typedForSecret = stripQuoteMarkers(text, replies).trim();
				if (
					secretAsk !== null &&
					typedForSecret &&
					looksLikeSecret(typedForSecret)
				)
					return "secret";
				/*
				 * THE ECHO'S PAINT IS THE CLEAR'S CLOCK ONLY WHILE THIS SEND IS STILL OUT.
				 *
				 * WHY THAT IS A CONDITION AND NOT A GIVEN (round-1 finding, UX U1 = QA Q1).
				 * The paint is not synchronous on this path: `paintPendingSend` applies it at
				 * the press only when a transcript for the origin is MOUNTED, and RETAINS it
				 * otherwise (`use-canonical-session`'s registry). A dictated send whose origin
				 * the reader has left has no such transcript, so the callback below runs at
				 * the origin's NEXT mount - seconds later, after `finishDraft` has already
				 * settled the send. The write it then made ("move what left into
				 * `inFlight`, empty the box") was therefore a record nothing would ever
				 * settle: the row kept `inFlight: <the message>` with an empty box, the next
				 * launch folded it back into the box (`rehydrateInputRows`), and Enter over it
				 * posted the sent words again - measured 4/4, and the store-level repro is
				 * in `shared-composer.test.mjs`'s retained-paint case.
				 *
				 * So the callback is the paint's clock, and `sendEnded` is the send's:
				 * a paint that arrives while the request is out still empties the box in the
				 * same commit the row appears (the reader came back mid-flight, and the
				 * mounted box must not hold words that are already sent); one drained after
				 * the send ended is a no-op, because the accept arm below is what clears the
				 * box by then - and on a failure the text must stay exactly where it is.
				 */
				let sendEnded = false;
				const accepted = await onSubmit(
					text,
					() => {
						if (sendEnded) return;
						/*
						 * The row records what left and empties the box in one write, which is
						 * what a remounted composer adopts (`textRevision`). Read from the store
						 * rather than from this render, because the box may have been re-keyed
						 * since.
						 */
						const box = useConversationInputStore.getState();
						box.beginInFlight(origin, { text, attachments, replies }, true);
					},
					{ dictatedAway: true, inputMode: options.inputMode },
				);
				sendEnded = true;
				/*
				 * THE SAME TERM ON THE ARM THE BUILT APP ACTUALLY TAKES (round-2 F2). A
				 * hydrating pane whose box still takes a press is not refused by this closure's
				 * gates at all: the press goes through `onSubmit` and comes back refused by the
				 * admission side, so answering `unavailable` here told the reader their chat
				 * "could not take a message" about a chat that was still opening. `isHydrating`
				 * is this render's copy of the pane's live hold, and the deliverer is
				 * re-registered on every render, so the value is the one in force at the press.
				 */
				if (accepted === false)
					return isHydrating ? "not-ready" : "unavailable";
				const box = useConversationInputStore.getState();
				/*
				 * AND THE CLEAR AN ACCEPTED AWAY SEND OWES ITS BOX IS THIS WRITE.
				 *
				 * Nothing else will empty the origin's row once the send has settled:
				 * `finishDraft` settles records, it does not write the box, and the paint
				 * that would have done it has either already run (a mounted transcript -
				 * where this write finds nothing left to clear and says so with
				 * `textLeaves` false) or is retained and will be skipped by `sendEnded`
				 * above. `record: false` is the whole point: the send is OVER, so there is
				 * no in-flight window left for a payload record to restore a crash from -
				 * `inFlight` here would be a message the app already delivered, offered
				 * back to the composer at the next launch.
				 *
				 * The write is conditional on the row still holding exactly the words that
				 * left (`beginInFlight`'s own `textLeaves`), so text typed in the origin
				 * while the request was out survives it.
				 */
				box.beginInFlight(origin, { text, attachments, replies }, false);
				box.addSubmittedMessage(origin, text);
				/*
				 * AND THE EMPTIED DRAFT LANDS NOW, not 300 ms from now: the writer that came
				 * home is another mount's - or nobody's - so a coalesced retire left the sent
				 * message restorable on the next launch, which is the draft resurrection
				 * `retireDraft` flushes against.
				 */
				flushComposerDraftPersist();
				return true;
			},
			[
				conversationId,
				isHydrating,
				isInputDisabled,
				noProvider,
				noModel,
				draftModelUnresolved,
				planForDraft,
				awaitingAnswer,
				secretAsk,
				onSubmit,
				attachments,
				replies,
			],
		);
		const deliverAwayRef = useRef(deliverAway);
		deliverAwayRef.current = deliverAway;
		/*
		 * THE REGISTRATION RUNS EVERY RENDER AND IS NEVER WITHDRAWN (bug 2).
		 *
		 * Fresh: the entry must hold the newest closure, or a gate that appeared while
		 * the user was away would be decided by the values of a render an hour old.
		 * Never withdrawn: after the switch this instance is the ONLY thing that can
		 * reach the page's send for its conversation, and the next mount overwrites the
		 * entry anyway. Unconditional on opted-in hosts rather than gated on an intent,
		 * because the intent is created at the press - after this render - and a host
		 * that mounted and switched inside one commit would otherwise never register.
		 */
		useLayoutEffect(() => {
			if (!conversationId) return;
			if (!dictatedAwayDelivery && !dictatedSends.has(conversationId)) return;
			dictatedSends.register(conversationId, (text, options) =>
				deliverAwayRef.current(text, options),
			);
		});

		/*
		 * THE SEND HALF OF "SEND RECORDING", run against the render in which the
		 * transcript is in the box.
		 *
		 * Three questions, in order, each of which ends the press WITHOUT a send:
		 *   1. is the take still being transcribed? (wait - `onSubmit` refuses it)
		 *   2. does the box hold exactly the draft-at-press joined with the
		 *      transcript? Anything else means the user typed or pasted while the
		 *      words were in flight, and sending would ship text they never meant to
		 *      send together; the box is left as it is.
		 *   3. does the normal submit path accept it? It is the SAME function Enter
		 *      and the Send button reach (attachments, steer-vs-prompt, the
		 *      no-provider refusal), run in dictated mode so a transcript can never
		 *      be read as a slash command, mint a credential span or skip the
		 *      secret confirm.
		 * Then slot B keeps its busy face until `sendBusy` falls: the submit sets it
		 * synchronously, so the first `submitting` render already sees it, and a
		 * submit that was never entered is released on that same render.
		 */
		useEffect(() => {
			if (sendRecordingPhase === "ready-to-submit") {
				if (isTranscribing) return;
				const pending = dictatedSendRef.current;
				if (!pending || pending.transcript === null) {
					setSendRecordingPhase("idle");
					return;
				}
				const { intact: draftMatches } = dictatedSendCheck({
					draftAtPress: pending.draftAtPress,
					transcript: pending.transcript,
					current: newMessage,
					join: joinTranscript,
				});
				const intact = !pending.draftEdited && draftMatches;
				/*
				 * THE STAY PATH RETIRES THE CONVERSATION-WIDE RECORD TOO (bug 2). This
				 * composer was still the one holding the conversation when the words landed,
				 * so the press's intent has done its job either way: a send it entered, or a
				 * box it deliberately left alone because the user had edited it.
				 */
				dictatedSendRef.current = null;
				if (pending.intentId) dictatedSends.end(pending.intentId);
				const entered = intact ? runSubmitRef.current(true) : false;
				setSendRecordingPhase((phase) =>
					sendRecordingNext(phase, {
						type: "checked",
						draftIntact: intact && entered,
					}),
				);
				return;
			}
			if (sendRecordingPhase === "submitting" && !sendBusy) {
				setSendRecordingPhase((phase) =>
					sendRecordingNext(phase, { type: "settled", sendBusy: false }),
				);
			}
		}, [sendRecordingPhase, isTranscribing, newMessage, sendBusy]);

		/*
		 * KEEP THE CARET ON A PRESS THAT LANDS ON A CONTROL THE BOX IS REFUSING WITH
		 * (QA round 2, Q-3).
		 *
		 * The Send, dictation and attach controls are `disabled` while this composer
		 * refuses, and the browser's default action for a `mousedown` is to move the
		 * caret to what was pressed. A disabled control cannot take focus, so that
		 * default does not fail harmlessly - it CLEARS focus to `document.body`
		 * instead. Measured, with the caret in a refused box still holding the
		 * reader's sentence: a real mouse press on the Send control ends
		 * `active=body, focused=false` where the keyboard path ends
		 * `active=textarea[Message]`, and QA round 3 measured the same row for the
		 * attach control (`attachPress active=body isComposer=false`) - which is why
		 * the suppression is on every control the refusal's own `isInputDisabled`
		 * term disables, rather than on the two the first measurement happened to
		 * land on. That is the mouse half of the defect this refusal exists to fix -
		 * the operator's "I type and nothing happens", one door over - and the words
		 * survive the press only because the box was kept `readOnly` rather than
		 * `disabled`.
		 *
		 * `preventDefault` suppresses ONLY the focus-changing default: the press still
		 * reaches the control, and a refused control fires no `click` in any case, so
		 * nothing that worked stops working.
		 *
		 * POINTERDOWN RATHER THAN THE SLASH ROWS' MOUSEDOWN, and the difference is
		 * measured rather than stylistic: a DISABLED control dispatches no mouse
		 * events at all in this browser (driven, document-level capture listeners: a
		 * `pointerdown` arrives on the disabled Send control and no `mousedown`
		 * follows, which is why the slash rows' technique fixes nothing here).
		 *
		 * Scoped to the refusal deliberately: outside it these controls keep the
		 * browser's normal press behaviour, and a control that is disabled for its OWN
		 * reason - an empty box's Send, the mic with no Radient credential - is not
		 * this composer refusing with anyone. The gate below is the whole of that
		 * scoping, and it is load-bearing in both directions: without it a blanket
		 * suppression would also swallow the press on inert background, which has to
		 * go on clearing the caret, and a live control has to be exactly what it was.
		 */
		const holdCaretOnRefusedPress = useCallback(
			(event: PointerEvent<HTMLButtonElement>) => {
				if (isInputDisabled) event.preventDefault();
			},
			[isInputDisabled],
		);

		/*
		 * THE SEND CONTROL'S OWN PRESS, which the refusal's own predicate does not cover
		 * (UX round 7, U27).
		 *
		 * The same suppression as above, widened to the terms THIS control is disabled by:
		 * `sendRefused` is the pair this branch added to its `disabled`, and a press on a
		 * control the box is refusing with has to keep the caret rather than clear it to
		 * `<body>`. The empty box is absent here on purpose - that control is disabled for
		 * its own reason, not because the composer refuses, so it keeps the browser's
		 * normal press behaviour, which is the distinction `holdCaretOnRefusedPress` exists
		 * to hold.
		 *
		 * AND IT ANSWERS THE WAY THE KEY DOES. The press used to be refused in silence while
		 * Enter raised "Connect a provider to send." for its window; two doors onto one
		 * refusal have to say the same thing, so the explanation is the same call the key
		 * makes - and it is withheld in the one state where the KEY is silent too, the box
		 * refusing input, because "a box that refuses input" and "nothing can answer" are
		 * two different facts and only the second is this press's to explain.
		 * `preventDefault` stays ONE call under one gate, for the reason the shared handler's
		 * own note gives: a second, ungated call would swallow the press on a control
		 * disabled for its own reason, which this refusal does not claim.
		 */
		const holdCaretOnSendPress = useCallback(
			(event: PointerEvent<HTMLButtonElement>) => {
				if (!isInputDisabled && !sendRefused) return;
				event.preventDefault();
				if (sendRefused && !isInputDisabled) explainRefusedSend();
			},
			[isInputDisabled, sendRefused, explainRefusedSend],
		);

		const handleRemoveAttachment = (id: string) => {
			if (conversationId) {
				removeAttachment(conversationId, id);
			}
		};

		const handleAttachFile = async () => {
			const origin = conversationId;
			if (!origin) return;
			// A native dialog can reply after the renderer switches chats. The
			// reservation, writes, and this render's warm callback belong to the origin.
			try {
				await withAttachmentIntake(origin, async () => {
					const result = await window.electron.ipcRenderer.invoke(
						"show-open-dialog",
						{ properties: ["openFile", "multiSelections"] },
					);
					if (result.canceled || result.filePaths.length === 0) return;
					for (const path of result.filePaths) {
						addAttachment(origin, { id: uuidv4(), path: normalizePath(path) });
					}
					onComposerInput?.();
				});
			} catch (error) {
				console.error("Failed to attach files from the native picker:", error);
			}
		};

		const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
			/*
			 * A REFUSED BOX TAKES NO PASTE (review round 1, MINOR 1). This path is NEW
			 * in this PR only in the sense that it became REACHABLE: `disabled` meant
			 * the textarea could not be a paste target at all, and `readOnly` does not -
			 * a read-only field is still focusable, so paste fires. Both branches below
			 * WRITE: a live capture takes the payload (`applyCapture`) and a
			 * file/image calls `addAttachment`, while the preview and the attach
			 * button beside them are already gated. Neither is an edit `readOnly` can
			 * suppress, because neither is an edit to the textarea's value.
			 */
			if (isInputDisabled) return;
			/*
			 * THE CREDENTIAL GATE IS THE FIRST BRANCH, ahead of every size and
			 * whitespace rule (`Editor._on_paste`). It is a MODE question — did the
			 * operator just type `/credential` here — and not a question about the
			 * payload: a one-line API key is nowhere near the thresholds an ordinary
			 * paste branch asks, so asking them first would insert the secret
			 * verbatim and the redaction would never happen at all.
			 */
			const pasted = event.clipboardData?.getData("text/plain") ?? "";
			if (pasted && captureRef.current.arm !== null) {
				const field = event.currentTarget;
				const captured = capturePasted({
					capture: captureRef.current,
					buffer: newMessage,
					caret: field.selectionEnd ?? newMessage.length,
					selection: {
						start: field.selectionStart ?? newMessage.length,
						end: field.selectionEnd ?? newMessage.length,
					},
					pasted,
					index: nextIndexRef.current,
					taken: takenCredentialNames(),
				});
				if (captured) {
					// ONE EDIT, and the browser's own paste does not also happen: the
					// capture is instant, never masked character by character, and a
					// secret must not exist in the document for even one frame.
					event.preventDefault();
					applyCapture(captured);
					if (captured.buffer) onComposerInput?.();
					setDisclosure(null);
					return;
				}
			}
			const rawQuoteClipboard =
				event.clipboardData?.getData(QUOTE_CLIPBOARD_MIME) ?? "";
			if (rawQuoteClipboard && pasted) {
				try {
					const parsed = JSON.parse(rawQuoteClipboard) as unknown;
					if (Array.isArray(parsed) && parsed.length > 0) {
						const incomingReplies: Reply[] = [];
						for (const item of parsed) {
							if (
								item &&
								typeof item === "object" &&
								typeof (item as { text?: unknown }).text === "string" &&
								typeof (item as { index?: unknown }).index === "number"
							) {
								const entry = item as {
									text: string;
									index: number;
									sourceRecordId?: unknown;
								};
								incomingReplies.push({
									id: uuidv4(),
									text: entry.text,
									index: entry.index,
									...(typeof entry.sourceRecordId === "string"
										? { sourceRecordId: entry.sourceRecordId }
										: {}),
								});
							}
						}
						if (incomingReplies.length > 0) {
							event.preventDefault();
							const field = event.currentTarget;
							const selStart = field.selectionStart ?? newMessage.length;
							const selEnd = field.selectionEnd ?? newMessage.length;
							const remapped = remapConflictingQuoteIndices(
								pasted,
								incomingReplies,
								newMessage,
								replies,
							);
							const nextBuffer =
								newMessage.slice(0, selStart) +
								remapped.text +
								newMessage.slice(selEnd);
							const nextCaret = selStart + remapped.text.length;
							const mergedReplies = pruneOrphanedInlineReplies(nextBuffer, [
								...replies,
								...remapped.replies,
							]);
							if (conversationId) {
								rememberQuoteGraveyard(conversationId, mergedReplies);
							}
							const resolvedCaret = commitQuoteBufferChange({
								prevBuffer: newMessage,
								nextBuffer,
								nextReplies: mergedReplies,
								nextCaret,
								markInput: true,
							});
							pushQuoteUndo({
								before: newMessage,
								after: nextBuffer,
								beforeReplies: [...replies],
								afterReplies: mergedReplies,
								beforeCaret: selEnd,
								afterCaret: resolvedCaret,
							});
							return;
						}
					}
				} catch {
					// Malformed custom clipboard payload: fall through to plain paste.
				}
			}
			/*
			 * AN ORDINARY PASTE IS ITS OWN PROVENANCE (QA round 6, Q-1). This is the
			 * fall-through — no capture armed — so the browser's own insert is about to
			 * happen and the payload is about to be IN the box, in the clear. Recording the
			 * run it brought in is what lets the lock see the keystroke after it; the record
			 * is asked for its word only while those bytes are still in the draft, exactly
			 * like the cancel's, so an emptied box is prose again.
			 */
			/*
			 * A PASTED FILE IS NOT ALSO PASTED AS ITS NAME (issue #1573). A Finder copy
			 * puts the file name(s) on `text/plain` beside the file items; the loop below
			 * attaches the files, so letting the browser's insert run as well typed the
			 * name into the prompt. Cancelled ONLY when that text is nothing but the
			 * names (`pastedTextIsOnlyFileNames`) - prose pasted alongside a file is the
			 * operator's and still lands. This sits AFTER the credential branch on
			 * purpose: an armed capture owns the paste whatever it carries. On macOS
			 * the event omits that `text/plain` entirely (QA round 1, Q1), so the
			 * predicate reads the pasteboard synchronously when files arrive alone.
			 * Only a paste whose insert still happens records its provenance run
			 * (review round 1, R3): a cancelled insert brings no bytes into the draft.
			 */
			if (pasteInsertsOnlyFileNames(event.clipboardData ?? null))
				event.preventDefault();
			else if (pasted) pastedRun.current = pastedCredentialRun(pasted);
			const items = event.clipboardData?.items;
			const origin = conversationId;
			if (!items || !origin) return;
			for (let i = 0; i < items.length; i++) {
				if (items[i].type.indexOf("image") === -1 && items[i].kind !== "file")
					continue;
				const file = items[i].getAsFile();
				if (!file) continue;
				void withAttachmentIntake(origin, async () => {
					// This render's callback warms the draft receiving the chip, even
					// if the active tab has changed while the reader was pending.
					if (await addFileBytes(origin, file)) onComposerInput?.();
				});
			}
		};

		/*
		 * A DROPPED FILE IS AN ATTACHMENT (issue #789).
		 *
		 * WHAT WAS WRONG. The composer presented a drop affordance and implemented
		 * none of it: nothing in the band cancelled `dragover`, so the file fell through
		 * to the page and was silently DISCARDED - measured on the built app, in this
		 * scene's own before half, which attaches nothing while a paste in the same pane
		 * still does. The green copy badge the user sees during the drag is the issue's
		 * report and not this rig's measurement: a dispatched drag cannot show what
		 * macOS paints (the set's README says so where it bounds the frames). `drop`
		 * does not even fire without that cancel, so this was not a handler missing its
		 * body; it was a target that had never been declared.
		 *
		 * THE GATE IS `handlePaste`'s, deliberately, and not the attach BUTTON's. The
		 * button also refuses while dictation runs (`isRecording || isTranscribing`),
		 * which is about the button's own job; a drop is direct manipulation like paste
		 * - the files are already in the user's hand - so it reads the one term every
		 * writer on this composer reads (`isInputDisabled`), and the send path's own
		 * gates still apply afterwards. When the box refuses, NEITHER `dragover` nor
		 * `drop` is cancelled, so the OS shows its own "no drop" cursor and nothing
		 * happens: the same silence a refused paste gives, said in the pointer's own
		 * language.
		 */
		const handleComposerDragOver = (event: DragEvent<HTMLDivElement>) => {
			/*
			 * WITHOUT THIS `preventDefault` THE `drop` EVENT NEVER FIRES - it is the whole
			 * of the reported defect rather than a detail of it.
			 *
			 * AND IT IS LIMITED TO FILE DRAGS, which is not tidiness: cancelling every
			 * `dragover` would also cancel the browser's own "drag selected text into a
			 * textarea and it inserts" path, so dropping prose on the composer would
			 * attach nothing AND insert nothing.
			 */
			if (isInputDisabled) return;
			if (!event.dataTransfer?.types.includes("Files")) return;
			event.preventDefault();
			event.stopPropagation();
			event.dataTransfer.dropEffect = "copy";
			setFileDragActive(true);
		};

		/*
		 * `relatedTarget` is what makes the leave honest: `dragleave` also fires while
		 * the pointer crosses between the band's own children (the box, the previews,
		 * the toolbar), so clearing unconditionally would make the affordance flicker
		 * at every internal boundary.
		 */
		const handleComposerDragLeave = (event: DragEvent<HTMLDivElement>) => {
			if (event.currentTarget.contains(event.relatedTarget as Node | null))
				return;
			setFileDragActive(false);
		};

		const handleComposerDrop = (event: DragEvent<HTMLDivElement>) => {
			setFileDragActive(false);
			if (isInputDisabled) return;
			const files = event.dataTransfer?.files;
			if (!files || files.length === 0) return;
			/*
			 * Cancelled whatever else happens below: the page's own answer to a dropped
			 * file is to navigate to it, and a drop this composer has decided not to take
			 * must not be answered by the window leaving.
			 */
			event.preventDefault();
			event.stopPropagation();
			const origin = conversationId;
			if (!origin) return;
			const dropped = Array.from(files);
			// One reservation covers the ordered gesture, including gaps between reads.
			// addDroppedFiles closes over this render's callback for the origin.
			void withAttachmentIntake(origin, () => addDroppedFiles(origin, dropped));
		};

		const addFileBytes = async (target: string, file: File) => {
			const sessionState = useCanonicalSessionsStore.getState();
			const isRemoteTarget =
				remoteOwnedId(
					sessionState.sessions,
					sessionState.placementFacts,
					target,
				) || Boolean(sessionState.drafts[target]?.peer);
			if (
				!isRemoteTarget &&
				isImageRefsSupported() &&
				file.type.startsWith("image/")
			) {
				const previewUrl = stageImagePreviewUpload(file);
				if (previewUrl) {
					const chipId = uuidv4();
					const explicitName = file.name?.trim() || undefined;
					addAttachment(target, {
						id: chipId,
						path: previewUrl,
						mimeType: file.type,
						bytes: file.size,
						...(explicitName ? { name: explicitName } : {}),
					});
					// Persist the resolved daemon digest back onto the staged chip once
					// the multipart pre-upload completes so the attachment survives reload
					// in ~120 B with zero inline base64.
					void stagedImagePreviewPromise(previewUrl)?.then((ref) => {
						if (!ref) return;
						updateAttachment(target, chipId, {
							digest: ref.digest,
							mimeType: ref.mime_type,
							bytes: ref.bytes,
						});
					});
					return true;
				}
			}
			const dataUrl = await readFileAsDataUrl(file);
			if (!dataUrl) return false;
			addAttachment(target, { id: uuidv4(), path: dataUrl });
			return true;
		};

		/*
		 * EVERY FILE IN THE GESTURE ATTACHES, in the drag's own order - `dataTransfer
		 * .files` is a list and a drag can carry several, so the rule is "all of them,
		 * in the order the OS listed them" rather than a first-file-only shortcut that
		 * would drop the rest in silence. Each one goes through the SAME store call the
		 * attach button and the paste path use (`addAttachment`), and they are awaited
		 * one at a time so the order the user sees is the order they dragged.
		 *
		 * THE REPRESENTATION IS THE PATH WHEN THERE IS ONE, and that choice comes from
		 * what the consumer requires rather than from what is easiest:
		 * `encodeAttachments` (features/chat/utils/attachment-encode.ts) takes both
		 * forms - a data URL is used as the base64 directly, a filesystem path has its
		 * bytes read in main over `api.readFile` - and both are then bounded by the same
		 * `boundImagesForBudget` before the send. What decides between them is the
		 * DRAFT: `conversation-input-store` is `persist`ed to localStorage, so a file
		 * stored as `data:` puts a base64 copy of itself on disk the moment it is
		 * dropped (a 5 MB image is about 6.7 MB of a budget that is usually 5-10 MB),
		 * while a path is a short string whose bytes are read only if the message is
		 * sent. The path form is also what the attach button already stores, real
		 * filename included - which is the name the chip prints.
		 *
		 * A FILE WITH NO PATH STILL LANDS, by the paste route: a `File` constructed in
		 * JS rather than backed by a file on disk (dragged out of another page) answers
		 * `""` from the preload call, and there the bytes are all the renderer will ever
		 * have.
		 */
		const addDroppedFiles = async (
			target: string,
			files: readonly File[],
		): Promise<void> => {
			let notified = false;
			for (const file of files) {
				const path = window.api?.getPathForFile
					? window.api.getPathForFile(file)
					: "";
				if (path) {
					addAttachment(target, { id: uuidv4(), path: normalizePath(path) });
				} else if (!(await addFileBytes(target, file))) {
					continue;
				}
				// Warm on the first successful write, while the origin is still held.
				if (!notified) {
					notified = true;
					onComposerInput?.();
				}
			}
		};
		const [fileDragActive, setFileDragActive] = useState(false);

		/*
		 * A suggestion FILLS the composer; it does not send.
		 *
		 * WHAT CHANGED UNDER THIS HANDLER. It is byte-identical on `main`, where the
		 * pool was a toy assistant's errands (trending stocks, MNIST, space invaders)
		 * and one press spending a demo request on tokens was cheap. This change
		 * replaced that pool with imperative asks that carry real side effects on the
		 * user's machine - set up the mobile relay and tunnel, review the repo and
		 * open a pull request, create a team - so the cost of a single click moved
		 * with the copy without the interaction being revisited. The app's own
		 * convention on this same surface is the opposite one: the slash picker under
		 * the same composer COMPLETES rather than runs ("Enter completes the command.
		 * Click completes /approvals."). The composer's own Send therefore stays the
		 * single place a message leaves, and `onSendMessage` is no longer reachable
		 * from the band at all.
		 *
		 * It also closes the draft loss at its source. The old handler cleared the box
		 * AND the persisted per-conversation draft (`setNewMessage("")`), so a stray
		 * press while the user was writing erased their sentence with no undo
		 * (round 1, U2). Filling would still REPLACE such a draft, which is why the
		 * chips are disabled outright while the box holds one - see
		 * `suggestionsDisabled` above.
		 */
		const handleSuggestionClick = (suggestion: string) => {
			if (isInputDisabled) return;
			/*
			 * THE FILL TAKES THE TYPED PATH, in the textarea's own order, because a
			 * filled label has to behave exactly like the same sentence typed by hand
			 * and a separate shortcut here would be a second path that can drift from
			 * that one (review round 2, M3). Each step is the typed path's own:
			 *
			 * - `setNewMessage` IS `useMessageInput`'s `handleChange` (the hook returns
			 *   it under the `setInputValue` key), which is the one steady-state writer
			 *   of the persisted per-conversation draft. So a filled label reaches the
			 *   draft store and survives a composer remount on the same terms a
			 *   keystroke does; `scripts/suggestion-stack-react.test.mjs` runs it.
			 * - `onComposerInput?.()` is the non-empty input signal the textarea's own
			 *   `onChange` fires (see its comment), so a chip press warms the session
			 *   or draft just like typing into the box. Without it the press would skip
			 *   the speculative runtime warm, so the send that follows would pay the
			 *   cold runtime spawn a typed sentence does not.
			 * - `pendingCaret`/`setCaret` is this file's convention for a programmatic
			 *   edit (`applyPlan` above): the value and the selection are written
			 *   together, so the caret is not left to whatever the browser does when the
			 *   DOM value is replaced. It lands at the END of the label, which is the
			 *   position "now edit what you just chose" means.
			 */
			if (suggestion) onComposerInput?.();
			pendingCaret.current = suggestion.length;
			setNewMessage(suggestion);
			setCaret(suggestion.length);
			/*
			 * The press lands on the chip, so the chip holds focus. Handing it back to
			 * the box is what makes the interaction "complete this, then edit it"
			 * rather than "complete this, then hunt for where to type": the caret is in
			 * the sentence the user just chose, which is the same place the slash
			 * picker's completion leaves them.
			 */
			textareaRef.current?.focus();
		};

		/*
		 * WHAT THE COMPOSER SAYS ABOUT THE CAPTURE (§10: each state visible AND
		 * explained).
		 *
		 * The TUI's own two sentences, verbatim, plus the unredact warning:
		 *
		 * - TYPING is the state where the operator most needs words, because their
		 *   keystrokes are producing bullets instead of characters — alarming rather
		 *   than reassuring unless something says it is deliberate AND how it ends,
		 *   so the sentence names the mask and both keys. An EMPTY span is the same
		 *   state with the other Enter outcome, so it gets its own sentence rather
		 *   than the pill promise (UX round 2, U10 — see the constants);
		 * - ARMED is shown only while the token is still the caret's own tail, which
		 *   is exactly when a space would open the span. The TUI shows its armed
		 *   notice in the picker's row, which only exists during the argument phase
		 *   and so can never paint next to the token; a composer has no such row, and
		 *   a notice that stayed up after the operator typed four more words would be
		 *   describing a mode that is no longer one keystroke away;
		 * - UNREDACTED outranks ARMED and TYPING cannot coexist with it. It reports a
		 *   state the operator did not ask to be in (they asked to cancel) and the one
		 *   where the next Enter discloses a secret, so it is the warning tone rather
		 *   than muted ink — the same reason the TUI posts it as a warning. The
		 *   sentence is built from the count here rather than stored, so the notice a
		 *   RESTORE raises and the notice the cancel raised are the same words from the
		 *   same authority (design round 2, D2).
		 */
		const credentialNotice = isTyping(capture)
			? capture.value !== ""
				? // Keyed on (buffer, value), so the first edit after the held Esc
					// restores the ordinary typing sentence without any reset path.
					escapeIsHeld(newMessage, capture)
					? credentialEscapeHeldNotice()
					: credentialTypingNotice()
				: credentialSessionId
					? credentialEmptySpanNotice()
					: credentialEmptySpanDraftNotice()
			: // The discard line stands only over the buffer the discard left, so the
				// next edit retires it the same way the hold is retired.
				discardedOver !== null && discardedOver === newMessage
				? credentialDiscardedNotice()
				: noticeLineFor({
						unredacted:
							unredactedChars !== null
								? // Only a draft persisted by a pre-2026-10-22 build can carry this:
									// no Esc writes characters into the box any more.
									unredactedNotice(unredactedChars)
								: null,
						/*
						 * ARMED OUTRANKS CLEARED (UX round 2, U10), and it is the same rule that puts
						 * the disclosure first: the sentence that knows what the NEXT keystroke will do
						 * beats the one reporting the last edit. Measured on round 1's order: arm the
						 * capture at the end of the buffer, clear a chip, and the line stopped saying
						 * the capture was armed while it still was.
						 *
						 * Measured at the END OF THE BUFFER rather than at the `caret` state, and the
						 * difference is a race rather than a nicety: `caret` lags one commit behind the
						 * keystroke that moved it, so a derivation that read it here would flicker the
						 * armed notice on and off between renders — and in the evidence play functions
						 * it did, producing a frame with the notice in one theme and not in the next.
						 * The line's tail is the true subject of the predicate (`CREDENTIAL_ARM` is
						 * anchored to the caret's own line end), and the end of the buffer is that same
						 * tail in every state the operator can be typing in.
						 */
						armed:
							capture.arm !== null &&
							armSpan(newMessage, newMessage.length) !== null,
						cleared:
							clearedReference === null
								? null
								: {
										key: clearedReference.key,
										index: clearedReference.index,
									},
						/*
						 * THE SHORTCUT'S OWN SPELLING, from the label the handler's copy uses
						 * (UX round 3, U15): the durable sentence has to name the key this
						 * platform actually listens for, and the platform is the composer's to
						 * know, not the copy module's.
						 */
						undoCap: lockedRunUndoCap(platform === "darwin"),
					});

		const shortcutText = useRecordingShortcutLabel(
			platform === "darwin" ? "mac" : platform === "win32" ? "win" : "linux",
			// Main dispatches start-speech only to the main window. The transcriptless
			// mini composer still records through its button, but has no chord door.
			!transcriptless,
		);

		/*
		 * WHERE FOCUS GOES WHEN A STAGED QUOTE IS REMOVED (UX round 1, U2).
		 *
		 * `removeReply` unmounts the chip whose own remove control held focus, and the
		 * browser then drops focus to `document.body` - no ring anywhere on the page,
		 * measured after both a pointer press and a keyboard Enter. The reader's next
		 * act is either removing the next quote or writing, so focus goes to the chip
		 * that takes the removed one's place (the list closes upward, so that is the
		 * next chip, or the last one when the removed chip was last) and to the
		 * composer once nothing is staged.
		 *
		 * The index is recorded HERE and the focus applied in an effect below, because
		 * the button that should take focus does not exist until the store change has
		 * rendered: `removeReply` is synchronous and the DOM is not. Reaching for the
		 * next chip by index is what makes repeated removals one Tab apart, which is
		 * the thing the reader is doing when they hit this.
		 */
		const pendingChipFocus = useRef<number | null>(null);

		const handleRemoveReply = (replyId: string) => {
			if (!conversationId) return;
			pendingChipFocus.current = unindexedReplies.findIndex(
				(reply) => reply.id === replyId,
			);
			removeReply(conversationId, replyId);
		};

		// biome-ignore lint/correctness/useExhaustiveDependencies: `replies` is the TRIGGER, not a value the body reads - the effect runs once per list change and reads the index the removal recorded, so listing the chips themselves would only re-run it against an already-cleared intent.
		useEffect(() => {
			const at = pendingChipFocus.current;
			if (at === null) return;
			pendingChipFocus.current = null;
			const chips = document.querySelectorAll<HTMLElement>(
				REPLY_CHIP_REMOVE_SELECTOR,
			);
			const next = chips[Math.min(at, chips.length - 1)];
			if (next) next.focus();
			else focusInput();
		}, [replies, focusInput]);

		/*
		 * The notice, one sentence plus at most two controls.
		 *
		 * The whole derivation used to live here: comparing the box against a held
		 * payload, choosing between "Restore message" and "Discard message", deciding
		 * whether the generic retry hint was true. All of that existed to explain a
		 * state where the user's message was somewhere they could not see or edit.
		 * The message is now in the box, so there is nothing to compare and nothing
		 * to explain: the sentence and the two actions come from the failure itself
		 * (`sendFailureCopy`, applied where the failure was classified).
		 *
		 * What is still decided here is whether `Clear` should render at all, and the
		 * rule is the old one, kept because it was right: a control that would do
		 * nothing invisible is noise. Clearing an EMPTY box is still meaningful when
		 * there is a claim to drop (or a returned payload waiting to be adopted), and
		 * it is that second half `hasSomethingToClear` reads.
		 */
		// biome-ignore lint/correctness/useExhaustiveDependencies: t() reads the locale store; locale invalidates a keyed notice even when its object is memoized by the page.
		const composerAlert = useMemo(() => {
			const boxPayload = buildSendPayload(newMessage, replies);
			const hasSomethingToClear = boxPayload !== "" || attachments.length > 0;
			/*
			 * `noProvider` FIRST, not only the notice text: live, the failure a user
			 * actually gets with nothing connected is the app's own 20-second timeout
			 * (the backend's 503 arrives after the IPC deadline at load), so the
			 * backend's sentence never matched and this action never appeared (UX round
			 * 2 N3). The condition the action answers is "nothing can answer", which
			 * this component already knows.
			 */
			const providerConnectActions =
				noProvider ||
				(sendError?.message && NO_PROVIDER_NOTICE.test(sendError.message))
					? [
							{
								// The memo survives locale changes; resolve copy when displayed.
								get label() {
									return t("ui.chat.composer.connect_provider");
								},
								onClick: () => useConnectProviderStore.getState().openConnect(),
							},
						]
					: [];
			return {
				message: sendError?.messageKey
					? t(sendError.messageKey)
					: sendError?.message,
				muted: sendError?.muted === true,
				polite: sendError?.polite === true,
				/*
				 * THE BACKEND'S "no model provider" REFUSAL ARRIVES HERE, as this
				 * alert, not as a transcript record. The action the transcript notice
				 * gained was therefore never rendered for the case it was written for -
				 * a user who sends with nothing connected got the sentence, a Settings
				 * path to type out, and no way to act (QA round 1 Q5, UX round 1 N3).
				 * One action, opening the same dialog the other surfaces open.
				 *
				 * AND THIS LIST IS THE ONE THING THIS BRANCH CONTRIBUTES TO THIS MEMO. The memo's
				 * own shape - the mute/politeness pair, `retry`, and the single `clear` hinge on
				 * `hasSomethingToClear` - is main's, from the composer series that replaced the
				 * held-claim register this branch's copy still carried, and the notice that reads
				 * these fields is main's too. So the fold is a PORT rather than a side: main's memo
				 * and main's notice, with this branch's action re-laid into it. See the note on the
				 * Send control's `disabled` for the other half of the same fold.
				 */
				actions: [...(sendError?.actions ?? []), ...providerConnectActions],
				retry: sendError?.retry === true,
				/*
				 * Clear is offered whenever the notice is - the box may hold the returned
				 * message, or a claim may be waiting to be dropped, and in both cases the
				 * user's way out is to empty the composer and be done with it. It is also
				 * the ONE control on the pairing arms, where the payload cannot be sent at
				 * all until the app is repaired.
				 *
				 * AND NOT on a MUTED notice, which is the other half of the same rule
				 * (spec §4's table gives both muted rows no actions). A muted notice is a
				 * statement of fact rather than a failure - the send lock ("Your last
				 * message is still sending.") and the late delivery ("Your earlier message
				 * was delivered.") - and on both the box holds text the user typed and
				 * still means to send. Clear beside that sentence is a destructive control
				 * offered over a state with nothing to repair, which is the shape this
				 * change exists to remove rather than relocate.
				 */
				clear:
					sendError?.muted !== true &&
					(sendError?.onClear !== undefined || hasSomethingToClear),
			};
		}, [sendError, newMessage, replies, attachments, noProvider, locale]);

		/*
		 * THE SESSION'S MODEL-ACCESS BAND: the runtime says the model this session
		 * runs is not signed in (`model_access: signed_out`), so the session cannot
		 * answer until a credential exists. Computed ahead of `useRadientSessionIssue`
		 * so non-tunnel scoping can also recognize a Radient `model_access` reading.
		 */
		const modelAccess = composerModelAccessReading(sessionStatus);

		/*
		 * Passive cache subscription to the machine default hosting (`enabled: false`
		 * issues zero network reads, keeping providerless mounts untouched) so
		 * non-tunnel Radient dead-grant callouts stay scoped to Radient chats.
		 */
		const cachedConfig = useQuery<ConfigResponse | null>(
			{
				queryKey: CONFIG_QUERY_KEY,
				queryFn: () => null,
				enabled: false,
			},
			skillReadClient,
		);
		const nonTunnelRadientRelevant = isNonTunnelCalloutRelevant({
			activeProvider: quotaNoticeSelection?.provider ?? null,
			modelAccessProvider: modelAccess?.provider ?? null,
			defaultHosting: cachedConfig.data?.values?.hosting ?? null,
			sendErrorCode: sendError?.code ?? null,
		});

		/*
		 * The session issue: the state of this machine's Radient sign-in, and the one
		 * action that starts it again when it is dead.
		 *
		 * Read HERE rather than in the transcript because the composer band is the
		 * session's own surface: every other standing fact about a session - its goal,
		 * the size of its plan, a held message, an interrupted turn - is stated in this
		 * band too, and the operator's report was that they had to go looking for this
		 * one at all.
		 *
		 * It renders NOTHING in the healthy case, which is the common one, and nothing
		 * for a backend that cannot answer the verdict either (see the hook's own
		 * capability gate), so a healthy machine and an older server both draw the
		 * composer exactly as they did before.
		 */
		const radientIssue = useRadientSessionIssue({
			relevantForNonTunnel: nonTunnelRadientRelevant,
		});

		/*
		 * No `iconSize` here. Every glyph below sits inside a `Button`, and the
		 * button variants carry `[&_svg]:size-4` / `size-3.5`, which override an
		 * SVG's own width and height - so a `size` prop on these icons states an
		 * intent it cannot deliver and reads as the rendered value to anyone who
		 * greps for it. It cost two rounds of review on a Storybook stand-in that
		 * copied these numbers faithfully and drew a composer the app does not
		 * draw. The variant owns the size; the call sites no longer claim to.
		 */

		/*
		 * THE SENTENCE'S LINE: the credential notice above the composer box. It had a
		 * second consumer - an invisible mirror below the group that cancelled the
		 * centring shift on an empty chat (UX round 4, U16) - which went when the band
		 * stopped centring the composer: a bottom-anchored box does not move when a
		 * line is added above it.
		 */
		const credentialNoticeLine = cn(
			"block text-body-sm",
			// The same padding step the interrupt notice beside the composer uses, so
			// the two sentences share one text edge with the box's own contents.
			isSmallView ? "px-2 pb-1" : "px-4 pb-2",
			// A plain-text credential in the box is the one state where the next
			// Enter discloses a secret, so it takes the warning role, not muted ink.
			unredactedChars !== null ? "text-warning" : "text-ink-muted",
		);

		/*
		 * THE QUEUED SECRET ASK'S LINE, kept out of `credentialNoticeLine` on purpose:
		 * that line turns warning-coloured while an inline capture is unredacted, and
		 * this sentence is neither a warning nor about that capture. The geometry is
		 * the same one the sentence above uses, so the two share a text edge.
		 */
		const secretAskNoticeLine = cn(
			"flex flex-wrap items-center gap-2 text-body-sm text-ink-muted",
			isSmallView ? "px-2 pb-1" : "px-4 pb-2",
		);

		/*
		 * Whether the closed box owes the reader WORDS, which is the state the
		 * placeholder cannot serve (UX round 1, U2): it paints only while the box
		 * is empty, and this is about a box holding the reader's own draft. The
		 * sentence renders beside the credential notice, in the same register and
		 * line style, only while both are true.
		 */
		const secretClosureNotice = secretAnswerPending && newMessage.length > 0;

		/*
		 * THE SESSION ISSUE, THE GAP BETWEEN IT AND THE BOX, AND THE ANNOUNCEMENT.
		 *
		 * IT IS AN `<output>` - the band's own element for an asynchronous line,
		 * which is what the sentence above the box uses too - and that is the fix
		 * for UX round 1's U2. The block ARRIVES on its own: the credential dies
		 * out of band, the 60 s poll finds it, and the callout appears while the
		 * operator is mid-sentence. That is news, and none of it was announced - a
		 * screen-reader user got nothing until they happened to tab into it.
		 * `output` carries the status role implicitly, which is also why this is an
		 * element rather than a `role="status"` attribute on a `div` (the lint
		 * rule the a11y set carries wants the element). `hidden` while there is no
		 * issue keeps the healthy band reserving no height and the region out of the
		 * accessibility tree, exactly as the sentence above it does. The `alert` role
		 * stays wrong here for the primitive's own reason: it is reserved for a
		 * callout rendered IN RESPONSE to an action, which is the composer's
		 * send-error alert.
		 *
		 * WHAT IS VERIFIED HERE AND WHAT IS NOT (agent review round 2, NIT-1; UX
		 * round 2, N7). Verified: the element, its implicit role, and the fact that
		 * the same node persists while the callout is up, so a poll that changes
		 * `needs sign-in` into `signing-in` is a content change in a standing region
		 * rather than a second mount. NOT verified: that any assistive stack SPEAKS
		 * the arrival. No screen reader is in the loop for this repository, and the
		 * arrival is the one case a live region is least reliable in - the region is
		 * `display: none` while healthy and the callout mounts inside it, so a
		 * stack that only watches an already-present region sees nothing. A
		 * permanently-present clipped region (`sr-only` rather than `hidden`) is the
		 * alternative shape; it was not taken here because it would reserve a
		 * clipped line in the healthy band for an announcement this round cannot
		 * measure either way. Recorded as unverified rather than claimed.
		 *
		 * THE GAP IS THE WRAPPER'S (design round 1, D1). Every other block above the
		 * composer leaves its own bottom step for that gap (`px-4 pb-2` / `px-2
		 * pb-1`, the status row's and the alert's own lists) - and the bordered
		 * callout, which imported the alert's PADDING but not its gap, therefore sat
		 * 0.5-1.0px above the composer's border at every width. Its ground is 1.02:1
		 * from the box's, so there was no lightness step to read the edge by either.
		 *
		 * The collision is what makes it more than untidy: the composer carries a 2px
		 * `outline-offset-2` ring whenever a draft is staged - i.e. in the DEFAULT
		 * state - so the ring's 4px of extent was painted INSIDE the callout's
		 * ground, drawing a green rule along its bottom edge and over its border at
		 * the rounded corners; the callout's border read as part of the composer's
		 * focus decoration. `branding.md` §5 gives the gap to the CONTAINER, which is
		 * why it is here and not an `mb-*` on the callout.
		 *
		 * `pb-2` AT BOTH WIDTHS, deliberately unlike its siblings. `pb-1` is 4px and
		 * the ring's extent is exactly 4px, so the compacted step that saves vertical
		 * space in the small view would put the ring's outer edge back on the
		 * callout's border. 8px is the band's own wide step, the minimum that clears
		 * the ring with room to read the two edges as two, and the callout is the one
		 * block up here that must not compact it.
		 *
		 * Rendered ONCE, above the box. It used to be mirrored below the group on an
		 * empty chat so its arrival would not move a centred composer (UX round 1,
		 * U5); the composer is docked at the band's foot now, so the arrival grows
		 * the band upward and the splash above yields, as the transcript does in a
		 * conversation.
		 */
		const radientIssueBlock = (
			<output
				className={cn(
					CHAT_MEASURE,
					"block pb-2",
					radientIssue.issue.kind === "hidden" && "hidden",
				)}
			>
				<RadientSessionIssueCallout
					issue={radientIssue.issue}
					onSignIn={radientIssue.start}
					onCancel={radientIssue.cancel}
					onDismiss={radientIssue.dismiss}
					onSnooze={radientIssue.snooze}
					isSmallView={isSmallView}
					/*
					 * Every control in this block is REPLACED by its own press (the action by
					 * Cancel, Dismiss by the action, and a completed sign-in by nothing at
					 * all), so the focused control is unmounted under the user and Chromium
					 * drops focus to `<body>` - 35 Tab stops from the control that replaced
					 * it. The block hands it back HERE for the status row's reason: this is
					 * where the composer's own ref lives (`UX round 2, U7`).
					 */
					onFocusComposer={() => textareaRef.current?.focus()}
				/>
			</output>
		);

		/*
		 * ONE MISSING SIGN-IN, ONE BLOCK (agent review round 1, R1-6; narrowed by
		 * design round 2, D7). A `radient/auto` session whose connector verdict says
		 * sign-in is required while `model_access` also reports `signed_out` for
		 * radient would stack the Radient callout and the band — two entrances to one
		 * remedy — so the band yields while the callout OWNS the sign-in. D7: the
		 * callout only owns it while it carries the remedy itself (its `Sign in` /
		 * `Retry`, or a flow in flight) — the `settled` refusals and `input-required`
		 * offer no sign-in action, and there the band's `Switch model` is the only one
		 * on screen, so those states keep it (`radientCalloutOwnsTheSignIn` states
		 * why; any other provider cannot collide with the connector).
		 */
		/*
		 * An INFORMATIONAL reading (healthy borrowed access, or access the runtime
		 * is still resolving on its own) asks nothing of the user, so it is not a
		 * standing card: the session strip carries it as an `i` icon beside the
		 * model and effort chips (`modelAccessIsInformational` records the
		 * per-state decision; operator report 2026-11-11).
		 */
		const modelAccessBlock =
			modelAccess &&
			!modelAccessIsInformational(modelAccess) &&
			!bandYieldsToRadientIssue(
				modelAccess,
				radientCalloutOwnsTheSignIn(radientIssue.issue),
			) ? (
				<output className={cn(CHAT_MEASURE, "block pb-2")}>
					<SessionModelAccessBand
						access={modelAccess}
						isSmallView={isSmallView}
						onSwitchModel={
							sessionStatus?.onCommand
								? () => sessionStatus.onCommand?.({ name: "model", args: "" })
								: undefined
						}
						onConnect={() =>
							useConnectProviderStore
								.getState()
								.openConnect({ providerId: modelAccess.provider })
						}
					/>
				</output>
			) : null;

		/*
		 * THE ACKNOWLEDGMENT'S TWO HALVES, ON ONE PREDICATE, AND ONE OF THEM IS
		 * LOAD-BEARING (agent review round 2 minor b, UX round 2's U7). The caption is
		 * a SIBLING of the control, so both read this: they cannot desync into an
		 * orphan caption beside a control that is not there.
		 *
		 * `isPreparing` IS AN EXPLICIT TERM, and that is the U7 fix rather than a
		 * convenience. A turn that goes busy inside the acknowledgment window used to
		 * REMOVE the acknowledgment (`isLoading && currentJobId` alone) - the very
		 * silence this change exists to remove, one transition later - and the
		 * deferred acquisition then landed as a live recording the user had no notice
		 * of. While the composer is acquiring, this control is the acknowledgment's
		 * carrier and the re-press door (U6), so it stays on screen for that window
		 * whatever the turn is doing; the ordinary rule resumes the moment the window
		 * closes.
		 */
		const micControlShown =
			isPreparing ||
			(!inlineSpeechBlocked &&
				!isRecording &&
				!isTranscribing &&
				!(isLoading && currentJobId));

		/*
		 * THE CLUSTER'S ROLES (`composer-slots.ts` owns the rules and the matrix).
		 *
		 * Two fixed slots, `[A][B]`, plus a third LEFT of them only while recording.
		 * Send and Stop are the SAME slot (B), so they are never drawn together and
		 * nothing the user aimed at moves when a turn starts or ends. Each role below
		 * is its own keyed button: a press that began on one role cannot complete as a
		 * click on another, because the old element unmounts.
		 */
		const dictationPhase = isRecording
			? isPaused
				? "paused"
				: "recording"
			: isTranscribing
				? "transcribing"
				: isPreparing
					? "preparing"
					: "idle";
		const hasPayload = inline.active
			? inline.hasPayload
			: newMessage.trim() !== "" || attachments.length > 0;
		const slotA = slotARole(dictationPhase, sendRecordingPhase);
		const slotC = slotCRole(dictationPhase);
		const slotPause = pauseSlotRole(dictationPhase);
		const showLongTranscriptCard =
			!inline.active &&
			shouldCollapseLongTranscript(newMessage, hasDictatedDraft);
		const cloudImageCount = attachments.filter((a) =>
			a.mimeType
				? a.mimeType.startsWith("image/")
				: /\.(png|jpe?g|gif|webp|bmp)$/i.test(a.path),
		).length;
		const cloudImagesReason = cloudImagesDisabledReason({
			cloudTargetIsCloud: paneIsCloud,
			localFallbackAtSend: false,
			imagesCount: cloudImageCount,
		});
		const paidSendBlocked =
			paidDraft &&
			paidDraft.phase !== "prepared" &&
			(paidDraft.phase !== "send_unknown" || paidDraft.text !== newMessage);
		const slotBBase = slotBRole({
			dictation: dictationPhase,
			alive: Boolean(canonicalStop?.active),
			stopping: canonicalStop?.stopping === true,
			hasPayload,
			refused:
				isInputDisabled ||
				sendRefused ||
				Boolean(
					inline.active && (inlineDictating || inline.sending || serverOffline),
				),
			sendBusy,
			admitted: sendAdmitted,
			sendRecording: sendRecordingPhase,
			// Dictated words are not sent unreviewed inside a masked capture.
			reviewRequired: isTyping(capture) || Boolean(inline.active),
		});
		// v1 cloud sessions are text-only: block Send on a refused image attachment
		// without widening the box-level `refused` input above - the textarea stays
		// editable so the reader can remove the image that caused the refusal.
		const slotB =
			cloudImagesReason !== null || paidSendBlocked
				? { ...slotBBase, enabled: false }
				: slotBBase;
		/*
		 * Stop and its pressed face are ONE element (same key): the press flips
		 * `stopping` while the pointer or the keyboard focus is still on it, and a
		 * remount there would drop focus mid-gesture.
		 */
		const slotBKey = slotB.role === "stop-busy" ? "stop" : slotB.role;
		const { ignore: ignoreCancelPress, arming: cancelArming } = useRoleGuard(
			slotC ?? "none",
		);
		const { ignore: ignoreConfirmPress, arming: confirmArming } =
			useRoleGuard(slotA);
		const { ignore: ignoreSlotBPress, arming: slotBArming } =
			useRoleGuard(slotBKey);
		/*
		 * A FOCUSED CONTROL THAT LEAVES THE ROW TAKES THE CARET WITH IT. When a role
		 * flip unmounts the button focus was on (Send -> Connecting, Confirm ->
		 * spinner), focus falls to <body> and the next keystroke goes nowhere; hand
		 * it to the field instead - but only if the cluster HAD focus, and not when
		 * the user blurred it on purpose (a focusout whose target is still mounted).
		 */
		const clusterHadFocusRef = useRef(false);
		const rolesKey = `${slotA}|${slotB.role}|${slotC}|${slotPause}`;
		// biome-ignore lint/correctness/useExhaustiveDependencies: `rolesKey` is the trigger; the body reads only refs and the document
		useEffect(() => {
			if (!clusterHadFocusRef.current) return;
			const active = document.activeElement;
			if (active && active !== document.body) return;
			clusterHadFocusRef.current = false;
			textareaRef.current?.focus({ preventScroll: true });
		}, [rolesKey]);

		// Mount one jump action, never a covered but still focusable copy behind
		// the Ask Bar. Composer menus keep their existing precedence in either slot.
		const jumpToLatest = !transcriptless &&
			!slash.open &&
			!at.open &&
			!skills.open && (
				<SubscribedScrollToBottomButton
					store={scrollToBottomStore}
					docked={dockScrollToBottom}
					visible={isFarFromBottom}
					onClick={scrollToBottom}
					hasNewActivity={hasNewActivity}
				/>
			);

		const inputContent = (
			<form
				onSubmit={handleSubmit}
				/*
				 * §C4's fourth region, and its second name: `Message composer`. The element is
				 * already the `form` the spec's order names, so the region is a label on what
				 * was here rather than a new wrapper - a wrapper would have made `form` a
				 * fifth landmark and this one its child.
				 *
				 * THE DOOR IS THE FIELD, marked below rather than inferred: `enterChatRegion`
				 * looks for this region's own `data-region-entry`, and the textarea is what a
				 * reader pressing `F6` into the composer is asking for. The region root is
				 * `tabIndex` -1 as a fallback for the states where the field is not mounted
				 * (the refusal notice replaces the box).
				 */
				data-chat-region="composer"
				aria-label={chatRegionLabel("composer")}
				tabIndex={-1}
				className="w-full"
			>
				{/* An owner's borrowed access is not a second local Radient login.
				 * Keep the runtime status visible without mounting another prompt. */}
				{!modelAccessOwnsRadientStatus(modelAccess) && radientIssueBlock}
				{/*
				 * The session's own model-access band, beside the Radient issue for the same
				 * reason: both are STANDING statements about the session's ability to run,
				 * and a state of the session outlives the outcome of one send. The block
				 * renders nothing unless the host published `model_access: signed_out`.
				 */}
				{modelAccessBlock}
				{/*
				 * THE MOVE HOLD, outboard of the box and inside the band: §2.4's strip, which
				 * names why the runtime cannot admit anything while the handoff runs. It sits
				 * with the other STANDING statements rather than beside the transient alert,
				 * because it is a state of the conversation and not an outcome of one send.
				 */}
				{deviceHold}
				{/*
				 * THE HOST'S OWN STANDING LINE, in the band with the other STANDING
				 * statements rather than beside the transient alert (see `hostNotice`).
				 * It renders before the alert for the same reason `deviceHold` does: a
				 * state of the surface outlives the outcome of one send.
				 */}
				{/*
				 * THE HOST'S REASON WHEN ITS PLACEHOLDER CANNOT BE READ (there is one
				 * only while the box is EMPTY — the browser stops painting a
				 * placeholder the moment the control has a value), and the host's
				 * reason is otherwise only ever in that attribute. A draft now
				 * survives leaving the page, so a reader can arrive with text in the
				 * box and then meet a readOnly box they cannot explain; this puts the
				 * host's own sentence in the band for exactly that state, and only
				 * for a host that supplied one. Chat passes no `hostNotice`, so this
				 * node is unreachable there.
				 */}
				{hostNotice?.blocksInput &&
				hostNotice.placeholder &&
				!hostNotice.statedByNode &&
				newMessage.trim().length > 0 ? (
					<p
						id={HOST_BLOCKED_REASON_ID}
						className="mb-2 text-meta text-ink-muted"
					>
						{hostNotice.placeholder}
					</p>
				) : null}
				{hostNotice?.node}
				{composerAlert.message !== undefined && (
					/*
					 * ONE SENTENCE, AT MOST TWO CONTROLS. THE WHOLE OF IT.
					 *
					 * This region used to carry a paragraph about a message being kept
					 * elsewhere, two paragraphs of held-claim register, a "what was not
					 * saved" clause, and three links (Restore, Discard, Stop holding it) -
					 * all of it describing machinery the user had no reason to know about,
					 * over a box that no longer held the message they had typed. The
					 * message is in the box now, so the notice has one job: say what
					 * happened, and offer the two things that could follow.
					 *
					 * `Retry` is the composer's own Send (`onRetry` calls the same path the
					 * button and Enter take), and `Clear` empties text, chips and quotes
					 * and drops the claim. Neither is an instruction to reproduce something
					 * by hand, which is what the old copy asked for.
					 *
					 * ABOVE THE BOX, not inside it: the composer box is one control with
					 * the same dock (`COMPOSER_BOX`), and folding non-interactive prose
					 * and two extra controls into it would put them inside the thing that
					 * ring frames. Sharing `CHAT_MEASURE` - the same container-keyed track
					 * `COMPOSER_BOX` resolves - keeps the two edge-aligned at every width;
					 * viewport-keyed classes that merely look equivalent drift from it in
					 * the band around the container's threshold, and a notice half a box-width off reads as
					 * unrelated chrome rather than as this composer's own failure.
					 *
					 * `role="alert"` rather than `aria-live="polite"`: a send that did not
					 * land is the assertive case. The user has just pressed Enter and what
					 * they do next depends on knowing it failed.
					 *
					 * Icon and weight, not colour alone, are what rank the line: `danger`
					 * is the highest-contrast ink in none of the twelve palettes, because
					 * the ink ramps order by design intent and `danger` is a hue role
					 * rather than a loudness rank. So the glyph marks which line is the
					 * failure and `font-medium` carries the salience a contrast contest
					 * cannot win. A MUTED notice (the send lock, a late delivery) is a
					 * statement of fact rather than a failure, so it takes neither.
					 */
					<div
						/*
						 * The late-delivery line is a STATUS, not an alarm: it is the app
						 * catching up, not a press that failed. Its own region rather than the
						 * failure's means a screen reader announces it once, without
						 * interrupting itself to repeat the sentence it just replaced
						 * (review round 2, NIT).
						 */
						role={composerAlert.polite ? "status" : "alert"}
						/*
						 * The rig's address for this row (`scripts/renderer-driver.mjs`'s
						 * `connection-drop` scene reads it, and waits on its clearance after a
						 * reconnect): the same structural-marker rule as `data-undelivered`.
						 */
						data-composer-notice
						/*
						 * THE QUEUED-SEND MARK (task-17, U2), by IDENTITY of the sentence:
						 * the queued line and the send lock are both muted statements of
						 * fact about a flight, so the register cannot tell them apart and
						 * neither can `role`. A reader (this repo's rigs included) that
						 * needs "is this the queued line" reads this marker rather than the
						 * copy, so the sentence can be reworded without moving the handle.
						 */
						data-composer-queued={
							sendError?.message === SEND_FAILURE_COPY.queuedSend
								? true
								: undefined
						}
						/*
						 * ONE ROW, THE SENTENCE AND ITS CONTROLS TOGETHER (design review
						 * round 1, D3). The alert used to stack a sentence line over an
						 * actions line: 42 px of a 168 px mini window for one sentence and
						 * one link, and the field moved ~47 px under the user's caret when
						 * it appeared. Inline is the same information in one wrapping row -
						 * a long sentence (a store refusal, an unreadable file's name) still
						 * wraps, and its control wraps with it. The regressions this must
						 * not reintroduce are the ones the old comment names: the controls
						 * keep their own hit targets (`min-h-6`, the 24 px floor) and the
						 * sentence keeps `min-w-0 break-words`.
						 */
						className={cn(
							CHAT_MEASURE,
							"flex flex-wrap items-center gap-x-3 gap-y-1 text-body-sm",
							isSmallView ? "px-2 pb-1" : "px-4 pb-2",
						)}
					>
						<p
							className={cn(
								/*
								 * `flex-nowrap items-start`, NOT `flex-wrap items-center` (design round 1,
								 * D4). A multi-line sentence (the dictated-away refusal names the chat and
								 * the reason) left the icon on a line of its own with the text starting on
								 * the next - a 14 px glyph alone above a paragraph reads as a broken layout.
								 * Nowrap keeps the glyph at the first line's left and `items-start` aligns
								 * it to that first line instead of to the paragraph's middle. The sentence
								 * span already owns `min-w-0 break-words`, so it still wraps inside the row.
								 */
								"flex min-w-0 flex-nowrap items-start gap-x-3",
								composerAlert.muted ? "text-ink-muted" : "text-danger",
							)}
						>
							{!composerAlert.muted && (
								<span className="flex shrink-0 items-center pt-0.5">
									<CircleAlert size={14} aria-hidden="true" />
								</span>
							)}
							{/*
							 * `min-w-0 break-words`, because the sentence is not always this
							 * app's: a store refusal names the volume, an unreadable attachment
							 * names the file, and either can carry a word the app does not
							 * control.
							 */}
							<span
								className={cn(
									"min-w-0 break-words",
									!composerAlert.muted && "font-medium",
								)}
							>
								{composerAlert.message}
							</span>
						</p>
						{(composerAlert.retry ||
							composerAlert.clear ||
							composerAlert.actions.length > 0) && (
							<>
								{composerAlert.actions.map((action) => (
									<Button
										key={action.label}
										type="button"
										variant="link"
										size="sm"
										className={cn(
											"min-h-6 cursor-pointer text-body-sm underline",
										)}
										onClick={action.onClick}
									>
										{action.label}
									</Button>
								))}
								{composerAlert.retry && sendError?.onRetry && (
									<Button
										type="button"
										variant="link"
										size="sm"
										/*
										 * WEIGHT RATHER THAN COLOUR, and that is the design round's
										 * finding (D2) answered without a second palette rule: the two
										 * ink roles these controls used (`ink` and `ink-dim`) measure
										 * 1.05-1.11 apart in sage, iceberg, localOperatorLight, dune and
										 * synth, so "Retry is the primary of the two" was invisible in
										 * five of the twelve themes. A weight difference is the same
										 * difference in all of them, and Retry is the control the
										 * sentence is asking for.
										 */
										className={cn(
											/*
											 * `font-semibold`, not `font-medium`: the button's own base
											 * already draws at medium weight, so a "medium" Retry is
											 * indistinguishable from Clear - measured by
											 * `composer-alert-geometry` at 500 for both, which is
											 * exactly the D2 finding the class was meant to answer.
											 */
											"min-h-6 cursor-pointer font-semibold text-body-sm underline",
										)}
										onClick={() => sendError.onRetry?.()}
									>
										{retryLabel()}
									</Button>
								)}
								{composerAlert.clear && sendError?.onClear && (
									<Button
										type="button"
										variant="link"
										size="sm"
										/*
										 * `aria-label` because "Clear" on its own names no object for a
										 * screen reader: read out of the notice it is a verb with nothing
										 * after it, and the visible label stays short on purpose (review
										 * round 1, U8).
										 */
										aria-label={t("ui.chat.composer.clear_message")}
										className={cn(
											"min-h-6 cursor-pointer text-ink-dim text-body-sm underline",
										)}
										onClick={() => sendError.onClear?.()}
									>
										{clearLabel()}
									</Button>
								)}
							</>
						)}
					</div>
				)}
				{/*
				 * What an interrupt left running, and NOT in the alert above.
				 *
				 * The band order the status row's comment records becomes row, alert,
				 * notice, box, and the notice sits INBOARD of the alert because both are
				 * transient results of a press while the row above is ambient context.
				 * It is a sibling rather than a child of the alert region because that
				 * region is the FAILURE register: it carries `text-danger` and
				 * `role="alert"`, and this sentence states the press's own ANSWER - a
				 * stop that worked, or one that found nothing running. Sharing the
				 * region would both paint the first as an error and inherit the alert's
				 * assertive announcement for a press the user made themselves - which is
				 * the same reason the notifier deliberately raises no banner for a
				 * completed `interrupted`. An `<output>` instead: it implies the same
				 * polite `status` role, and its own definition - the outcome of a user
				 * action - is this sentence exactly.
				 *
				 * Null in the common case by construction - see `interruptNotice` - so
				 * a stopped turn with nothing under it leaves the band's height alone.
				 * The idle answer is one of the non-null cases now (a press that found
				 * nothing to stop gets the sentence, not silence - operator incident,
				 * 2026-10-07), and it belongs here for the same reason: it is the
				 * outcome of the user's own action, which is what this `<output>` is
				 * for. The padding steps are the alert's own, and they put this line one
				 * padding step (16px at the default rung, 8 at the small one) inside
				 * the box's OUTER edge - the same track the send-error alert resolves,
				 * and NOT the textarea's text edge, which is that plus the textarea's
				 * own step. Design round 1's D1 measured both (16/25 dev px at 1x,
				 * +17/+25.5 CSS live): the two lines stacked here therefore do not share
				 * a column with the placeholder beneath them, which is pre-existing and
				 * which moving would move the alert too.
				 */}
				{interruptNotice && (
					/*
					 * `<output>` rather than a `role="status"` div, and the element is doing
					 * real work rather than satisfying a linter: the role it implies IS
					 * `status` (polite, an atomic whole), and its definition - the result of
					 * a calculation or the outcome of a USER ACTION - is exactly this
					 * sentence. `block` is needed because the element defaults to inline and
					 * carries the padding steps the alert beside it uses.
					 */
					<output
						className={cn(
							CHAT_MEASURE,
							"block text-body-sm text-ink-muted",
							isSmallView ? "px-2 pb-1" : "px-4 pb-2",
						)}
					>
						{interruptNotice}
					</output>
				)}
				{/*
				 * THE ASIDE PANEL, ABOVE THE BOX AND INSIDE THE BAND.
				 *
				 * In-flow and unportaled, like every other above-composer surface this band
				 * carries (the status row, the interrupt notice, the alert). It is a SIBLING of
				 * the box's anchoring wrapper rather than a child of it, so the slash popup —
				 * whose `bottom-full` resolves against that wrapper — still paints in its own
				 * strip and never inside the panel. And it is a plain element rather than a
				 * Radix layer, which is the whole fix: a modal traps focus and disables the
				 * pointer outside itself, and the composer underneath is the surface the user
				 * still has to type in (`aside-panel.tsx` carries the mechanism).
				 *
				 * The conditional renders into ITS OWN SLOT: a falsy child keeps its position in
				 * this children list, so the wrapper after it keeps its index and the textarea
				 * is never unmounted and remounted — the one thing in this band that must not be
				 * recreated under the user's hands.
				 */}
				{asideSessionId && aside !== null && (
					<AsidePanel
						sessionId={asideSessionId}
						sessionStreaming={asideStreaming}
						adoptQueueSupported={asideAdoptQueue}
						isSmallView={isSmallView}
						/*
						 * The panel's own controls take focus with them when they close it, so
						 * the control that owns the textarea hands it back (UX round 1, U6).
						 */
						onReturnFocus={() => textareaRef.current?.focus()}
					/>
				)}
				{/*
				 * THE STOP QUESTION, LAST IN THE BAND AND SO NEAREST THE BOX.
				 * The band's order is row, alert, notice, aside panel, then this, then
				 * the box: everything above states a fact about the conversation or a
				 * previous press, while this is a question the control below has just
				 * asked, so it takes the step closest to that control. Same measure and
				 * padding steps as the alert beside it, which is what keeps the choices
				 * on the composer's own column instead of the window's.
				 */}
				{stopConfirmation ? (
					<div
						className={cn(
							CHAT_MEASURE,
							isSmallView ? "px-2 pb-2" : "px-4 pb-2",
						)}
					>
						{stopConfirmation}
					</div>
				) : null}
				{/*
				 * THE SENTENCE AND THE BOX SHARE ONE ANCHORING ELEMENT, and that is the round-3
				 * fix for the composer's own layout around the capture (design round 3, D1; UX
				 * round 3, U14; code review round 3, MAJOR 1; QA round 3, Q1/Q2).
				 *
				 * Why the notice is not inside the box, in one measured paragraph: the composer
				 * is pinned by its BOTTOM edge, so anything added UNDER the box pushes the text
				 * up. Measured on a populated pane at 1380x868 with the same rig, a 20px line
				 * injected below the box moves `textarea.y` 757.00 -> 737.00 (a full 20.00px),
				 * while the same line above the box moves it 757.00 -> 757.00 (0.00px): the
				 * transcript above yields instead. That is what makes "the text the operator is
				 * typing does not move when the capture arms" hold, and it is why the manager's
				 * own candidate - the sentence below the box - was measured and rejected: it is
				 * the one position that costs the typed line the sentence's full height. (An
				 * empty chat is pinned the same way now - the composer is docked at the band's
				 * foot and the splash above it yields - so the answer is 0.00px on both panes
				 * without the mirror the centring band used to need.)
				 *
				 * The wrapper is also the slash popup's anchor. The list renders `absolute
				 * bottom-full`, so anchoring it HERE - above the sentence - is what keeps the
				 * armed state's completion list from painting over the armed state's sentence;
				 * anchored to the box instead, the two occupy the same strip and the popup (a
				 * later sibling) wins.
				 *
				 * AND THE WRAPPER CARRIES THE MEASURE, which is a round-4 fix rather than
				 * tidiness (design round 4, D1). The popup's `left-0 right-0` resolves against
				 * its CONTAINING BLOCK, so moving the anchor from the box (which carries
				 * `CHAT_MEASURE`) to this wrapper silently re-pointed the list at the COLUMN:
				 * measured on the same story and the same viewport against live `origin/main`,
				 * the list was x 63..961 (w 898 - the box's own edge) on `main` and x 48..976
				 * (w 928) here, and in a 1332px column 241..1139 (898) became 48..1332 (1284),
				 * a 192px overhang on each side. A positioning wrapper that the thing it
				 * positions does not measure against is a second measure by accident, which is
				 * precisely what `chat-measure.ts` exists to prevent. The notice and the box
				 * keep their own `CHAT_MEASURE` because each is read as the composer in its own
				 * right (the notice's width is asserted on its own by the suites).
				 */}
				<div className={cn(CHAT_MEASURE, "relative w-full")}>
					{/*
					 * The popup is a CHILD of this anchoring wrapper and renders `absolute
					 * bottom-full`, i.e. deliberately outside the box's content area, above it.
					 * It is NOT portaled, unlike the Radix menus and
					 * tooltips: those get their portal AND their positioning from
					 * Popper, whereas this list is anchored to one element that never
					 * moves relative to its own containing block, so `bottom-full` on a
					 * `relative` parent is the whole positioning story and a portal
					 * would mean hand-rolling anchor tracking on scroll and resize --
					 * more machinery, and a mechanism this codebase has nowhere else
					 * (`createPortal` appears in no renderer file).
					 *
					 * The cost of staying unportaled is that ANY ancestor which
					 * establishes a vertical clipping context erases it, with no
					 * symptom other than an invisible list, because the overflow is on
					 * the far side of the scroller's origin so there is nothing to
					 * scroll to. That is exactly what an `overflow-y-auto` on the
					 * composer band did (round 2, R1). Keep every bound between here
					 * and the band on the popup's SIBLINGS, never on its ancestors.
					 */}
					<SlashSuggestionsPopup
						state={slash}
						onPick={handleSlashPick}
						onActionPick={handleSlashAction}
					/>
					{/*
					 * MOUNTED AFTER THE SLASH POPUP, and that order is the whole of the
					 * "which list owns this caret" answer: the two grammars can both be live
					 * (`/team @foo`), they anchor to the same 4px strip, and the later sibling
					 * is the one on top. The key handler routes `@` first to match. See
					 * `handleComposerKeyDown` for why no tiebreak was added to the grammars
					 * instead.
					 */}
					<AtSuggestionsPopup state={at} onPick={handleAtPick} />
					{/*
					 * THE `$` LIST, after the `@` popup for the same sibling-order reason:
					 * the three anchor to one strip, and the later sibling is the one on
					 * top. The three cannot all be up at once by construction — each
					 * suppresses itself where another's grammar claims the caret — so the
					 * order is what keeps "the visible list owns the keys" true if any two
					 * are ever live together, which is the identical argument the `@`
					 * mount records.
					 */}
					<SkillSuggestionsPopup state={skills} onPick={handleSkillPick} />
					{/*
					 * THE SCROLL-TO-BOTTOM DISC, anchored to this wrapper because this wrapper
					 * IS the composer's top edge (§G5): the disc is `bottom-full`, so it sits
					 * 12px ABOVE the panel at whatever height the panel has.
					 *
					 * HIDDEN WHILE A COMPOSER MENU IS OPEN, which is the other half of D15:
					 * the slash list, the `@` picker and the `$` list anchor to this same 4px
					 * strip, and a disc floating over the menu's own last row is the overlap
					 * the round photographed. It is also not drawn at all when the reader is
					 * already at the newest row (`isFarFromBottom`), so the two states that
					 * own this strip are never drawn together.
					 */}
					{!dockScrollToBottom && jumpToLatest}
					{/*
					 * The capture's own sentence, in the `<output>` register the interrupt notice
					 * above the composer already uses: the result of a user action, said politely.
					 *
					 * IT SITS ABOVE THE BOX, IN FLOW, AND COSTS THE TYPED LINE NOTHING. Both
					 * earlier rounds kept it INSIDE the composer and paid in the same currency -
					 * the composer's own height changed when the sentence arrived, so the line
					 * under the caret moved: round 1 reserved a 19.5px band above the textarea and
					 * still grew 4px on arming, round 2 moved it onto the 32px control row, where
					 * a 353.86px sentence in 296.55px of free row wrapped to two lines and grew the
					 * row 32 -> 39px at 1380, became a 168x78 block (and took the cwd chip's label
					 * from 236px to 96px) at 950, and a 76.7px-wide, 175.5px-tall ribbon with the
					 * row tripled at 800 - this app's own `WINDOW_MIN_WIDTH`.
					 *
					 * Here it takes the composer's whole width instead of the row's leftovers, so
					 * the wrapping is the sentence's own measure and not a ribbon, no control can
					 * be landed on, and the working-directory chip and the readings strip - the two
					 * neighbours whose widths used to decide the sentence's fate - are out of the
					 * argument entirely.
					 *
					 * ON AN EMPTY CHAT the composer is docked at the band's foot like everywhere
					 * else (§G2), so the sentence arriving above the box grows the band upward and
					 * the splash yields its line; the typed line does not move. The centring band
					 * this used to cost 13.75px on, and the mirror that paid it back (UX round 4,
					 * U16), are both gone.
					 *
					 * AN EMPTY SENTENCE RENDERS NO BOX AT ALL, so the idle composer reserves
					 * nothing and is geometrically the composer that was there before the gesture
					 * existed; `aria-describedby` is still set only while there is a sentence, so
					 * an idle composer is not described by an empty element (UX round 1, U7).
					 */}
					<output
						id={CREDENTIAL_NOTICE_ID}
						className={cn(
							CHAT_MEASURE,
							credentialNotice ? credentialNoticeLine : "hidden",
						)}
					>
						{credentialNotice}
					</output>
					{/*
					 * THE CLOSED BOX'S OWN SENTENCE, for the state the placeholder cannot
					 * reach (UX round 1, U2): the composer is paused for the secret request
					 * above, and the box holds a draft no placeholder will explain to. It
					 * takes the capture notice's line style and the same text edge, and is
					 * wired into `aria-describedby` below while it renders; conditionally
					 * rendered rather than `hidden`-classed because the same reserve-nothing
					 * rule applies to it as to the sentence above.
					 */}
					{secretClosureNotice && (
						<output
							id={SECRET_CLOSURE_NOTICE_ID}
							className={cn(CHAT_MEASURE, credentialNoticeLine)}
						>
							{/*
							 * RESOLVED WHERE IT RENDERS, NOT WHERE THE MODULE LOADS. The sentence is
							 * catalogue copy (`ui.chat.composer.secret_closure_notice`), so `t()` has
							 * to run in the render body: a module-level `const` - which is what this
							 * was - freezes the English string at import and hands every locale the
							 * same sentence (i18n audit, C1). The component subscribes to the locale
							 * above, so a switch redraws this line with the draft still in the box.
							 */}
							{t("ui.chat.composer.secret_closure_notice")}
						</output>
					)}
					{/*
					 * THE QUEUED SECRET ASK'S STANDING SENTENCE, and its door. It is an
					 * `<output>` for the reason the two sentences above are: the ask can arrive
					 * while the user is mid-sentence, which is news, and it is not an error.
					 * The empty box is covered too -- unlike the closure notice, whose empty
					 * case is the placeholder's -- because this is a fact about the
					 * conversation rather than the reason a refusal has no words.
					 *
					 * REPLACED, NOT STACKED, BY THE CONFIRM: the confirm is the answer to this
					 * state, and two blocks saying what to do with one password is noise.
					 */}
					{secretAsk && secretConfirm === null && (
						<output
							id={SECRET_ASK_NOTICE_ID}
							className={cn(secretAskNoticeLine, CHAT_MEASURE)}
						>
							<span className="min-w-0">
								{t("ui.chat.composer.secret_ask_notice")}
							</span>
							<Button
								type="button"
								size="sm"
								variant="secondary"
								/*
								 * THE USER'S OWN PRESS, so the drawer's entry move runs: the open
								 * is requested as a chord, which is the rail's spelling, and the
								 * keyboard lands on the card the way it does from the header
								 * chip (UX round 1, U4).
								 *
								 * AND IT IS A DOOR THE DRAWER ALREADY WALKS THROUGH (UX round 2, U6).
								 * The chord only ASKS for the entry move; the drawer runs it when the
								 * focused control carries one of its door marks, and it only lets a
								 * request through unguarded from `<body>` or the menu trigger. A real
								 * press leaves focus on this button, so without the mark the drawer
								 * opened with the keyboard still outside it - and an Escape there was
								 * not the lane's (`askClaimsEscape` said false) while the interrupt
								 * ladder said true, so it could stop the running turn. The mark is the
								 * same one the composer chip publishes, and it makes this control a
								 * door for the return and the Escape claim as well as the entry.
								 */
								data-lo-ask-item-toggle=""
								onClick={() => secretAsk.onOpen()}
							>
								{t("ui.chat.composer.secret_ask_open")}
							</Button>
						</output>
					)}
					{/*
					 * THE SENTENCE FOR A PRESS THAT DID NOT LAND (agent review round 1, M1;
					 * UX round 1, U1). It sits where the standing sentence does, says which
					 * fact stopped the fill, and is cleared by the next edit -- the drawer is
					 * already on screen beside it, so the card's own refusal is visible too.
					 */}
					{secretRefusal !== null && secretConfirm === null && (
						<output
							id={SECRET_ASK_REFUSAL_ID}
							className={cn(secretAskNoticeLine, CHAT_MEASURE)}
						>
							<span className="min-w-0">{secretRefusal}</span>
						</output>
					)}
					{secretConfirm !== null && (
						/*
						 * A NAMED GROUP, and a real one (agent review round 1, N1; design round
						 * 1, D5): focus moves into this row on the arm, and a screen reader
						 * that announces `Put in secret field` with no question is announcing
						 * a button whose subject is somewhere else on the page. `fieldset`
						 * rather than `div role="group"` because it IS a group of related
						 * controls and the element carries that role natively - the reset
						 * classes below are what keep it drawn exactly as the div was.
						 *
						 * `tabIndex={-1}` MAKES IT PROGRAMMATICALLY FOCUSABLE, not a Tab stop:
						 * while a Put is in flight it is where the keyboard goes instead of
						 * `<body>` (see the effect above).
						 */
						<fieldset
							ref={secretConfirmGroup}
							tabIndex={-1}
							id={SECRET_CONFIRM_ID}
							aria-labelledby={SECRET_CONFIRM_MESSAGE_ID}
							aria-busy={secretFilling}
							onKeyDown={(event) => {
								if (event.key !== "Escape") return;
								event.preventDefault();
								if (secretFilling) return;
								cancelSecretConfirm();
							}}
							className={cn(
								"m-0 min-w-0 border-0 p-0",
								secretAskNoticeLine,
								CHAT_MEASURE,
							)}
						>
							<span id={SECRET_CONFIRM_MESSAGE_ID} className="min-w-0">
								{secretFilling
									? t("ui.chat.composer.secret_confirm_sending")
									: t("ui.chat.composer.secret_confirm_message")}
								{/*
								 * HOW MUCH IS ABOUT TO GO (UX round 1, U5). The rule can be
								 * wrong about a wrong-looking line, and the default is `Put`;
								 * a count is the one fact that lets a reader notice that
								 * `README.md` is not what they meant before a second Enter
								 * puts it in the field.
								 *
								 * THE COUNT KEEPS ITS PLACE WHILE THE PUT IS IN FLIGHT (design round 2,
								 * D12): dropping it rewraps the row and moves the button the press just
								 * landed on (83 -> 72 px at 520, 119 -> 100 at 340). Hidden rather
								 * than removed, and `invisible` rather than `hidden`, so it occupies the
								 * same width it did a moment ago and is not announced under "Sending…".
								 *
								 * THE SPACE IS REAL TEXT, not margin (design round 2, D11/UX round 2,
								 * N-a): `ml-1` gave the sighted gap while `textContent` and the screen
								 * reader's label read "go?15 characters". `whitespace-nowrap` keeps the
								 * number and its unit on one line at 520 px, where they used to split.
								 */}
								<span
									className={cn(
										"whitespace-nowrap",
										secretFilling && "invisible",
									)}
									aria-hidden={secretFilling || undefined}
								>
									{` ${t("ui.chat.composer.secret_confirm_chars", {
										count: secretConfirm.value.length,
									})}`}
								</span>
							</span>
							<Button
								ref={secretConfirmPrimary}
								type="button"
								size="sm"
								disabled={secretFilling}
								onClick={fillSecretConfirm}
							>
								{secretAsk?.fillable
									? t("ui.chat.composer.secret_confirm_put")
									: t("ui.chat.composer.secret_confirm_put_multi")}
							</Button>
							<Button
								type="button"
								size="sm"
								variant="secondary"
								disabled={secretFilling}
								onClick={sendSecretConfirm}
							>
								{t("ui.chat.composer.secret_confirm_send")}
							</Button>
							<Button
								type="button"
								size="sm"
								variant="ghost"
								disabled={secretFilling}
								onClick={cancelSecretConfirm}
							>
								{t("ui.chat.composer.secret_confirm_cancel")}
							</Button>
						</fieldset>
					)}
					{/*
					 * The outside-workspace mentions, described rather than drawn: `sr-only`,
					 * because the fill already says it to a sighted reader and a second visible
					 * line under the box is the geometry every round of this composer has had to
					 * argue for. It renders only while there is something to say, so an ordinary
					 * draft is not described by an empty element.
					 */}
					{outsideMentions > 0 && (
						<span id={MENTION_OUTSIDE_NOTICE_ID} className="sr-only">
							{t("ui.chat.composer_notes.outside_mentions", {
								count: outsideMentions,
							})}
						</span>
					)}
					{/*
					 * The way back to the failed message's controls, described rather than
					 * drawn, and the same shape the mention notice above uses: `sr-only`,
					 * because the hint is for the reader whose focus is in this box and
					 * cannot see that the controls above are one Shift+Tab away (UX round
					 * 1, U3). It renders only while the line is on screen, so an ordinary
					 * draft is not described by an empty element.
					 */}
					{deliveryRemediesReachable && (
						<span id={DELIVERY_REMEDIES_HINT_ID} className="sr-only">
							{t("ui.chat.composer.delivery_remedies_hint")}
						</span>
					)}
					<div
						className={cn(
							COMPOSER_BOX,
							CHAT_MEASURE,
							isSmallView && "composer-dock-compact",
							// Reserve a perimeter treatment for an actual file drop, never typing focus.
							fileDragActive &&
								"outline-dashed outline-2 outline-ink-dim -outline-offset-2",
						)}
						/*
						 * The geometry rigs' handle on the composer's own MEASURE, on the
						 * `data-lo-composer-band` / `data-lo-composer-tip` convention: this is the box
						 * the band centres, i.e. the edge a surface sharing the conversation's measure
						 * has to line up with, and the classes that produce it are not a selector (a
						 * re-skin that moves the measure would move them with it).
						 * `scripts/interrupt-esc-proof.mjs` reads its left edge against §G3's stopped
						 * line's - the operator's report of 2026-09-27 measured the two apart.
						 */
						data-lo-composer-measure=""
						data-tour-tag="chat-input-textarea"
					>
						<div
							className="composer-dock-shelf"
							data-lo-composer-shelf=""
							data-lo-composer-shelf-reserved={reserveMetadata ? "" : undefined}
							data-lo-composer-chrome-arrived={
								shelfChromeArrived ? "" : undefined
							}
							data-lo-cached-metadata={sessionStatus?.cached ? "" : undefined}
						>
							{shelfStart}
							{dockScrollToBottom && jumpToLatest}
							{/*
							 * Gated on whether a directory is KNOWN, not on whether it is
							 * truthy, and not on the session being idle.
							 *
							 * Two unsatisfiable-condition bugs in the same three lines,
							 * one after the other. The original `!canonicalStop` gate
							 * could never be true in the canonical chat - the stop
							 * control is passed unconditionally - so the chip was
							 * unreachable from v0.16.0 even though it was still mounted
							 * here. Replacing it with `{cwdToShow && ...}` then made the
							 * chip able to DELETE ITSELF: `""` is a legal value of the
							 * staged cwd, it is falsy, and this chip is the only writer
							 * of `state.cwd` now the full-width bar is gone. So clearing
							 * the field unmounted the one control that could set it
							 * again, and `cwd` is persisted, so the app came back from a
							 * restart still with no chip - unrecoverable without
							 * devtools.
							 *
							 * `!== undefined` is the honest question: undefined means "no
							 * directory is known for this conversation", which is the one
							 * case with nothing to render. An empty string means "known,
							 * and empty" - a state the chip has an affordance for, and
							 * the reason its `unset` branch is reachable again.
							 *
							 * Cloud locality renders its own workspace picker (`cloudWorkspaceNode`)
							 * beside this gate rather than widening it: the local chip must never
							 * mount on a fake placeholder path when a cloud chat has no local cwd.
							 */}
							{cloudImagesReason ? (
								<output
									data-cloud-images-hint=""
									className="basis-full px-2 pb-1 text-meta text-warning"
								>
									{cloudImagesReason}
								</output>
							) : null}
							{cloudWorkspaceNode}
							{cwdToShow !== undefined && (
								<DirectoryIndicator
									ref={cwdChipRef}
									currentWorkingDirectory={cwdToShow}
									abbreviateHome={sessionStatus?.servingLocality !== "remote"}
									writePath={cwdWritePath}
									tooltipClassName="composer-dock-tooltip"
									pending={cwdPending}
									pendingAccepted={cwdPendingAccepted}
									readOnlyReason={
										cwdWritePath
											? undefined
											: (cwdReadOnlyReason ?? moveUnavailableReason())
									}
								/>
							)}
							{shelfStatus && (
								<ErrorBoundary
									fallbackRender={() => null}
									resetKeys={[conversationId]}
								>
									<SessionStatusStrip
										composerPickerHost={composerPickerHost}
										frontend={shelfStatus.frontend ?? openingPreview ?? null}
										deferHeldLabel={deferReconnectNotice}
										onCommand={shelfStatus.onCommand}
										draftTakes={draftTakes}
										onViewDraftUsage={onViewDraftUsage}
										// The control dispatcher also exists while commands are offline.
										// Consult its locale-scoped registry, not the draft or the model.
										usageAvailable={
											!paneIsCloud &&
											slash.available &&
											slash.commands.some(
												({ name, destination }) =>
													name === "usage" && destination === "usage",
											)
										}
										effortEntities={shelfStatus.effortEntities}
										draft={shelfStatus.draft || Boolean(openingPreview)}
										onOpenDraftPicker={shelfStatus.onOpenDraftPicker}
										draftResolution={shelfStatus.draftResolution}
										held={shelfStatus.held}
										contextHeld={shelfStatus.contextHeld}
										readingsDropped={shelfStatus.readingsDropped}
										pendingModel={shelfStatus.pendingModel}
										pendingEffort={
											shelfStatus.settingsIntents
												? intentOverride(shelfStatus.settingsIntents.slots)
														.effort
												: (shelfStatus.pendingEffort ?? null)
										}
										withholdContext={shelfStatus.withholdContext}
										contextReadOnly={shelfStatus.contextReadOnly}
										jobDuration={shelfStatus.jobDuration}
										pendingModelQueued={
											shelfStatus.settingsIntents?.slots?.model?.state ===
											"queued_next_step"
										}
										cloudCompute={shelfStatus.cloudCompute}
										cloudStarting={shelfStatus.cloudStarting}
										costChannels={shelfStatus.costChannels}
									/>
								</ErrorBoundary>
							)}
						</div>
						<div
							className="composer-dock-editor bg-elevated"
							data-lo-composer-editor=""
							data-glass-region="composer"
						>
							{/*
							 * SESSION VOICE'S OWN BAND (design spec `voice-composer/SPEC.md` §1):
							 * the history panel, the strip and the "on in another session" notice
							 * all live INSIDE this box, above the field, because all three describe
							 * the input mode of the box below them. Nothing is added under the
							 * header any more.
							 */}
							<VoiceComposerStrip
								sessionId={voiceSessionId}
								onScrollToNewest={scrollToBottom}
								isSmallView={isSmallView}
							/>
							{inline.chip}
							{(unindexedReplies.length > 0 || attachments.length > 0) && (
								/*
								 * The previews carry their own bound, on a SIBLING of the popup
								 * rather than on an ancestor of it.
								 *
								 * These two are the composer's only unbounded content: attachment
								 * tiles are 100px each and wrap, and replies stack, so a dozen
								 * attachments grew the band past the window and took the send
								 * controls off the bottom with nothing left to scroll them back
								 * (measured: 40 tiles + 10 replies made the band 1126px in an
								 * 872px viewport, send button off screen). Bounding them HERE
								 * bounds the band as a consequence -- 377px at every load -- so
								 * the band needs no max-height of its own and therefore no
								 * scroller, which is what keeps the slash popup above it
								 * reachable.
								 *
								 * This is the pattern the textarea below already uses
								 * (`max-h-28` plus its own `overflow-y-auto`): each growable part
								 * of the composer caps itself and scrolls internally, so no
								 * wrapper has to clip on behalf of its children. ~240px shows two
								 * full rows of tiles before scrolling.
								 */
								<div className="max-h-[240px] shrink-0 overflow-y-auto">
									{unindexedReplies.length > 0 && (
										<ReplyPreview
											replies={unindexedReplies}
											onRemoveReply={handleRemoveReply}
										/>
									)}
									{attachments.length > 0 && (
										<AttachmentsPreview
											attachments={attachments}
											onRemoveAttachment={handleRemoveAttachment}
											disabled={
												isInputDisabled || isRecording || isTranscribing
											}
											byteSizes={attachmentByteSizes}
										/>
									)}
								</div>
							)}
							{/*
							 * THE FIELD STAYS MOUNTED WHILE RECORDING AND WHILE TRANSCRIBING (the
							 * operator's report; research §2's "recording is a state of the composer,
							 * not a screen").
							 *
							 * The arms that used to live here swapped the whole field for the
							 * indicator or the `Processing audio` panel - a full-width, washed,
							 * bordered block at the exact moment their author was mid-thought - and
							 * the draft VANISHED at the press. That is the defect this change is:
							 * the words stay where they are, and the recording state is the small
							 * strip below them.
							 */}
							{/*
							 * The textarea and its MIRROR, in one isolated wrapper.
							 *
							 * `isolate` is load-bearing rather than tidy: the overlay paints at
							 * `-z-10` so the pill sits UNDER the glyphs the textarea paints, and
							 * without a stacking context here a negative index paints behind the
							 * composer box's own `bg-surface` — i.e. no pill at all, with nothing
							 * on screen to say why (CSS 2.1 appendix E: negative-z children come
							 * before in-flow block backgrounds).
							 */}
							{showLongTranscriptCard && (
								<LongTranscriptCard
									text={newMessage}
									collapsed={longTranscriptCollapsed}
									controlsId={composerTextareaId}
									onToggle={() =>
										setLongTranscriptCollapsed((collapsed) => !collapsed)
									}
									silenceSkippedSecs={dictationSilenceSkippedSecs}
								/>
							)}
							<div className="composer-dock-field relative isolate w-full">
								<CredentialOverlay
									text={newMessage}
									payloads={payloadsRef.current}
									capture={capture}
									held={escapeIsHeld(newMessage, capture)}
									fieldRef={textareaRef}
									mirrorRef={mirrorRef}
									isSmallView={isSmallView}
								/>
								<QuoteOverlay
									text={newMessage}
									spans={quoteSpans}
									fieldRef={textareaRef}
									mirrorRef={quoteMirrorRef}
									isSmallView={isSmallView}
								/>
								{/*
								 * The mention chips, in the same `isolate` wrapper and at the same depth as
								 * the credential pill: both draw behind the glyphs the textarea paints, and
								 * neither takes the pointer. The two never overlap in practice — a chip is a
								 * path token and a pill is a credential marker — but if they ever did, the
								 * chip's fill would sit under the pill's, which is the right way round: the
								 * pill marks a value the app holds and the chip marks a file the text names.
								 */}
								<AtMentionOverlay
									text={newMessage}
									spans={atMentions.spans}
									resolved={atMentions.resolved}
									fieldRef={textareaRef}
									isSmallView={isSmallView}
								/>
								{/*
								 * The highlight's two layers. `ComposerHighlight` owns the mirror, the
								 * scroll write and the geometry correction; this JSX owns the input, so
								 * the composer's key handling, its autosize and its refs are untouched by
								 * the paint. The wrapper adds no size of its own — the mirror is
								 * `absolute` — so the band's layout is exactly what the bare textarea
								 * produced, and the credential overlay above stays a SIBLING of it
								 * rather than an ancestor.
								 */}
								<ComposerHighlight
									draft={newMessage}
									runs={composerRuns}
									textareaRef={textareaRef}
									fieldClassName={composerTextBox(isSmallView)}
									refused={isInputDisabled}
								>
									<textarea
										id={composerTextareaId}
										ref={textareaRef}
										data-region-entry
										/*
										 * Hold AskBar external digit shortcuts whenever the composer is
										 * in a non-ordinary composition mode even if `value` is empty
										 * (inline reply, dictation, IME, credential capture, `/btw`
										 * aside, staged attachments/replies, or completion popup).
										 */
										{...(inline.active ||
										isRecording ||
										isPreparing ||
										isTranscribing ||
										composing ||
										isTyping(capture) ||
										secretConfirm !== null ||
										aside !== null ||
										attachments.length > 0 ||
										replies.length > 0 ||
										slash.open ||
										at.open ||
										skills.open
											? { [COMPOSER_ASK_DIGIT_HOLD_ATTR]: "" }
											: undefined)}
										className={cn(
											// The box model comes from ONE place, shared with the mirror:
											// any drift between these two moves the pill off the characters
											// it sits under.
											composerTextBox(isSmallView),
											// `block`, and it is a fix rather than a style choice (design round 3,
											// D1; code review round 3, MAJOR 1's sibling; QA round 3, Q2). The
											// wrapper above is a block container, and a textarea left at its
											// default `inline-block` sits in a LINE BOX there — so the wrapper
											// measured 39.7px around a 34px field (the strut's descender space)
											// and the composer box came out 5.7px taller than `origin/main`'
											// in EVERY state, idle included (61.4..179.1 against 61.4..173.4),
											// moving the control row, the ring and the box's bottom edge.
											// On main the field is a direct child of the box's flex column and
											// is blockified by it, which is why there was nothing to see there;
											// the overlay's wrapper is what introduced the line box, so the
											// field states its own display rather than depending on a parent's
											// formatting context to do it.
											"block",
											showLongTranscriptCard
												? longTranscriptCollapsed
													? "max-h-14"
													: "max-h-72"
												: isSmallView
													? "max-h-24"
													: "max-h-28",
											"field-sizing-content resize-none overflow-y-auto bg-transparent",
											/*
											 * THE HIGHLIGHT'S OWN SWITCH. `caret-ink` is explicit because `caret-color: auto`
											 * follows `color`, which is transparent here - an invisible caret in the app's primary input.
											 * The ink comes back the moment no run is painted, so an ordinary draft keeps its native
											 * rendering (and its spellcheck squiggle).
											 */
											highlighting ? "text-transparent caret-ink" : "text-ink",
											"composer-dock-textarea outline-none placeholder:text-ink-dim",
											// A composer that REFUSES input STEPS COLOUR rather than fading
											// (branding: disabled changes colour, never opacity), and without
											// this the only signal was `cursor: not-allowed` after the user
											// had already typed into a field that will not accept anything.
											//
											// `read-only:` is the pair that fires now, because the refusal
											// is expressed as `readOnly` on the element below. The
											// `disabled:` pair stays BESIDE it: nothing sets `disabled` on
											// this element any more, and deleting the pair would let a
											// future `disabled` state ship with no ink step at all - the
											// exact defect the pair was added for.
											//
											// A HOST THAT REFUSES DOES NOT WEAR THAT INK (design review
											// round 2, D6). `ink-disabled` measures 1.99:1 on the box's
											// `elevated` fill in the dark brand and 2.96:1 in the
											// light one, and the exemption it carries assumes the
											// state's MEANING is carried somewhere else that meets the
											// floor - the transcript, in chat. On a host page the box's
											// own words can be the only carrier of the reason (the
											// Agents page's "Finish or cancel your edit first."), so
											// with `blocksInput` the box steps to `ink-muted` the way
											// the host's band sentence does. The refusal still reads
											// as one: dimmer than a draft's `ink`, `cursor:
											// not-allowed`, `aria-disabled`, plus the band and the
											// strip.
											hostNotice?.blocksInput
												? "read-only:text-ink-muted read-only:placeholder:text-ink-muted disabled:text-ink-disabled disabled:placeholder:text-ink-disabled"
												: "read-only:text-ink-disabled read-only:placeholder:text-ink-disabled disabled:text-ink-disabled disabled:placeholder:text-ink-disabled",
											inline.active && "read-only:text-ink",
										)}
										placeholder={
											/*
											 * THE ONE SENTENCE THE BOX CARRIES, and the ORDER is the rule rather than
											 * the strings: `composerPlaceholder` holds it (with the reason each term
											 * sits where it does), so the chain cannot be reordered into a state the
											 * app cannot be in and then photographed as one.
											 *
											 * The two facts this call is built from: `sendInFlight` is this composer's own
											 * unsettled press, and `sendingUnsettled` is the STORE's row for this
											 * conversation (`sendUnsettledForSession` -> `draftRowForSession`, over the
											 * row's own `pending`), which is what
											 * survives the New-chat identity flip - a flag held by the panel being replaced
											 * cannot, which is what review round 2's R2-1 found in the round-1 wiring. They
											 * are OR'd because they are the two halves of one fact at two scopes, and the
											 * sentence is earned by the SCENARIO rather than by the box: while a send from
											 * this conversation is going out, the empty box says so, and `Waiting for the
											 * agent` takes over once it has settled. See `composerPlaceholder` for why that
											 * outranks `awaitingReply` and what it must never claim.
											 *
											 * `asideAttached` is the attached `/btw` panel, which re-routes this box's
											 * Enter off the record. Where its term sits in the order - after the two
											 * refusals and the gate, ahead of both send-state sentences - and why each
											 * side of that position is load-bearing is stated on `composerPlaceholder`.
											 *
											 * WORDING AND INDICATOR. Sentence case, no ellipsis, no spinner, in the
											 * composer's existing idiom - every state this box has ever had is one
											 * of these strings and nothing else (design rounds 2 and 3). The
											 * transcript already carries the turn's single liveness element while
											 * this is true (branding section 7's working line, fed by the page's
											 * `admitting`), so a second visible indicator here would be a second
											 * liveness statement about one turn - and the new state ADDS no
											 * layout: `pending-send` is geometrically `idle` with one word
											 * changed, measured in the committed pair. What does move, in a send
											 * carrying an attachment, is the band losing the chip row when the
											 * echo paints (253px -> 125px at 1024 in the same pair): that is the
											 * payload leaving, not an indicator arriving, and the field and the
											 * control row hold their position through it (design round 1, D4).
											 */
											isRecording
												? isPaused
													? t("ui.chat.composer_media.paused")
													: t(COMPOSER_PLACEHOLDER.recording)
												: inline.active
													? inline.placeholder
													: composerPlaceholder({
															unavailable,
															accessEnded,
															secretAnswer: secretAnswerPending,
															inputDisabled: isInputDisabled,
															awaitingAnswer,
															asideAttached: aside !== null,
															sendingUnsettled: sendUnsettled || sendInFlight,
															awaitingReply,
															busyDefaultMode,
															/*
															 * The press's own window (round 1, D6): the box says the
															 * press landed instead of re-teaching `Esc stops` under a
															 * finger that already pressed. Read from the same object
															 * the control is drawn from, so the two cannot disagree
															 * about a press.
															 */
															stopping: canonicalStop?.stopping === true,
															// The last reading before the invitation: nothing is in
															// flight and the box is not refused, but no model
															// provider is connected, so the invitation is a lie
															// (design audit section 6).
															noProvider,
															/*
															 * The host's own sentence for the invitation slot, when
															 * it has one (the mini view's copy); every sentence
															 * above still outranks it, and absent means the app's
															 * own idle line.
															 */
															idle: placeholderOverride,
															// The host's own words for its own states (D1/D5); absent on
															// every chat mount, which is what keeps chat unchanged.
															hostLine: hostNotice?.placeholder ?? null,
															/*
															 * Voice on in THIS conversation and not paused: the band
															 * above says it is listening, and the box says typing is
															 * still welcome. A paused rig hands the microphone back, so
															 * the ordinary invitation is true again.
															 */
															voiceOn: voiceOnHere && !voicePaused,
														})
										}
										value={visibleText}
										/*
										 * The IME half of the paint: the composition string is drawn by the BROWSER, is not
										 * in the mirror, and would be invisible under `text-transparent`, so zero runs turn
										 * both the runs and the transparency off while it is being typed.
										 */
										onCompositionStart={() => setComposing(true)}
										onCompositionEnd={() => setComposing(false)}
										onChange={(e) => {
											if (inline.active) {
												inline.change(e.target.value);
												return;
											}
											/*
											 * THE KEYBOARD TOUCHED THIS BOX (arch §4.2): the input-mode
											 * flag behind `mixed`/`typed`. Set HERE because this
											 * handler is the one door every human edit arrives
											 * through, and it does not fire for the transcript's own
											 * programmatic write (a controlled value change is not an
											 * `input` event) - which is exactly the distinction.
											 */
											sawTypingRef.current = true;
											/*
											 * THE MIRROR'S SECOND DOOR. Every buffer mutation that is NOT an
											 * intercepted keystroke arrives here — Backspace, Delete, a
											 * selection, a drop, an IME commit, and any paste that fell through
											 * — and `applyDomEdit` maps the edit onto the held value at the
											 * index the operator sees. The first door is the printable-key
											 * branch of `handleCredentialKeyDown`, which never lets the
											 * character reach the DOM at all; this one is the belt for the
											 * routes a keyboard gate cannot see.
											 *
											 * `origin` is "typing" because a change IS a keystroke-shaped
											 * event on this control — an arrival (a restored draft, a seed) is
											 * written through `setNewMessage` by its own caller, never through
											 * the DOM's change event for a textarea the user is in.
											 */
											const next = e.target.value;
											// A user-cleared draft is not a failed send's optimistic clear.
											if (!next.trim() && chatDictation?.takes)
												chatDictation.clear();
											const at = e.target.selectionStart ?? next.length;
											/*
											 * In-composer quote chip drag-move: Chromium dropped the
											 * marker text natively at the exact visual drop caret, so
											 * compute the insertion point relative to `prevBuffer` and
											 * reposition cleanly via `moveQuoteSpan`.
											 */
											const pendingDrop = pendingQuoteDropRef.current;
											if (pendingDrop !== null) {
												pendingQuoteDropRef.current = null;
												draggingQuoteRef.current = null;
												const marker = pendingDrop.fromSpan.marker;
												const prev = pendingDrop.prevBuffer;
												let prefix = 0;
												const minLen = Math.min(prev.length, next.length);
												while (
													prefix < minLen &&
													prev[prefix] === next[prefix]
												) {
													prefix += 1;
												}
												const insertAt = next.startsWith(marker, prefix)
													? prefix
													: Math.max(0, at - marker.length);
												const moved = moveQuoteSpan(
													prev,
													pendingDrop.fromSpan,
													insertAt,
												);
												if (moved !== null) {
													const resolvedCaret = commitQuoteBufferChange({
														prevBuffer: prev,
														nextBuffer: moved.nextBuffer,
														nextReplies: [...pendingDrop.prevReplies],
														nextCaret: moved.nextCaret,
														syncReplies: false,
													});
													pushQuoteUndo({
														before: prev,
														after: moved.nextBuffer,
														beforeReplies: [...pendingDrop.prevReplies],
														afterReplies: [...pendingDrop.prevReplies],
														beforeCaret: pendingDrop.fromSpan.end,
														afterCaret: resolvedCaret,
													});
												} else {
													const keepAt = pendingDrop.fromSpan.end;
													pendingCaret.current = null;
													pendingSelectionRef.current = null;
													lastSelectionRef.current = {
														touched: true,
														start: keepAt,
														end: keepAt,
													};
													setCaret(keepAt);
													setFieldSelection({ start: keepAt, end: keepAt });
													textareaRef.current?.setSelectionRange(
														keepAt,
														keepAt,
													);
													setNewMessage(prev);
												}
												return;
											}
											const crossDropReply = pendingCrossDropReplyRef.current;
											if (crossDropReply !== null) {
												pendingCrossDropReplyRef.current = null;
												let prefix = 0;
												const minLen = Math.min(newMessage.length, next.length);
												while (
													prefix < minLen &&
													newMessage[prefix] === next[prefix]
												) {
													prefix += 1;
												}
												let suffix = 0;
												const maxSuffix = minLen - prefix;
												while (
													suffix < maxSuffix &&
													newMessage[newMessage.length - 1 - suffix] ===
														next[next.length - 1 - suffix]
												) {
													suffix += 1;
												}
												const droppedSlice = next.slice(
													prefix,
													next.length - suffix,
												);
												const remapped = remapConflictingQuoteIndices(
													droppedSlice,
													[crossDropReply],
													newMessage,
													replies,
												);
												const finalDropBuffer =
													next.slice(0, prefix) +
													remapped.text +
													next.slice(next.length - suffix);
												const mergedReplies = reconcileQuoteReplies(
													finalDropBuffer,
													[...replies, ...remapped.replies],
												);
												const nextCaret = prefix + remapped.text.length;
												commitQuoteBufferChange({
													prevBuffer: newMessage,
													nextBuffer: finalDropBuffer,
													nextReplies: mergedReplies,
													nextCaret,
													markInput: true,
												});
												return;
											}
											/*
											 * ANY EDIT OF THE BOX RETIRES THE LOCKED RUN'S RECORD (code review round 2,
											 * MINOR 1). The rule is "one edit ends it", and this is the edit: the
											 * first keystroke, backspace, paste or drop that changes the draft. Content
											 * equality could not say that — an edit that returned the box to the same
											 * text left the record armed, and a `⌘Z` hours later put the consumed line
											 * back. The programmatic writes the composer makes (a splice, a stage, the
											 * undo itself) do not pass through here, so they do not clear it.
											 */
											lockedRun.current = null;
											const applied = applyDomEdit(
												captureRef.current,
												newMessage,
												next,
												at,
												"typing",
											);
											const repaired = reconcileQuoteEdit(
												newMessage,
												replies,
												applied.buffer,
											);
											const finalBuffer = repaired.repaired
												? repaired.nextBuffer
												: applied.buffer;
											const finalCaret = repaired.repaired
												? (repaired.caretHint ??
													Math.min(at, finalBuffer.length))
												: applied.buffer !== next
													? applied.caret
													: at;
											if (repaired.repaired || applied.buffer !== next) {
												// Either a masked capture rewrote the span or quote repair
												// stripped a partially mutated marker remnant.
												pendingCaret.current = finalCaret;
												setCaret(finalCaret);
											} else {
												setCaret(at);
											}
											lastSelectionRef.current = {
												touched: true,
												start: finalCaret,
												end: finalCaret,
											};
											setFieldSelection({
												start: finalCaret,
												end: finalCaret,
											});
											reconcileQuoteReplies(finalBuffer, replies);
											if (applied.capture !== captureRef.current)
												setCapture(applied.capture);
											// Fire on every non-empty buffer edit so draft warming
											// re-arms after selection/cwd/peer/recipient changes,
											// `retireDraftWarm` (404),
											// or a transient mint failure. `useWarmSession` and
											// `ensureDraftWarm` are latched in O(1), so repeat calls
											// while already warm or minting are no-ops.
											if (finalBuffer) onComposerInput?.();
											/*
											 * The capture's own write, stamped so the whole-buffer teardown can
											 * tell it from a replacement some other writer made. A DOM change
											 * reaches here without passing `applyCapture`, which is exactly why
											 * the stamp is not optional: without it, the operator's own
											 * keystroke would read as an external write and end the gesture it
											 * is in the middle of.
											 */
											captureOwnedBuffer.current = finalBuffer;
											// An abandoned capture (the drop and IME routes) settles the box
											// here rather than through `applyCapture`, so the §6 write has to
											// be asked for here too.
											persistDraft(applied.capture, finalBuffer);
											setNewMessage(finalBuffer);
											// Editing the text answers the alert. Leaving it up over a
											// draft the user has since changed is the defect this whole
											// change replaces, and moving the banner to the composer
											// would only have moved that defect closer to the eye.
											//
											// After a dwell, though: the message is two sentences plus up
											// to three controls, and a user who reaches straight for the
											// keyboard lost all of it before finishing the first word -
											// including the remedy buttons. The alert still goes on the
											// edit, just not before it can be read.
											if (
												Date.now() - alertShownAt.current >=
												ALERT_READ_DWELL_MS
											)
												sendError?.onDismiss?.();
										}}
										onSelect={(e) => {
											if (inline.active) return;
											const field = e.target as HTMLTextAreaElement;
											/*
											 * A CARET REPORT THAT ARRIVES BEFORE THE COMPOSER'S OWN
											 * CARET WRITE LANDS IS A REPORT ABOUT THE CARET IT REPLACED.
											 *
											 * `applyCapture` parks the caret it is about to set in
											 * `pendingCaret` and the layout effect applies it with the
											 * buffer. A `select`/`selectionchange` still in flight from the
											 * PREVIOUS edit therefore reaches this handler between the state
											 * write and its commit, carrying the older buffer (the render
											 * closure has not moved yet) and the older offset — a pair that
											 * is internally consistent and describes a state the composer
											 * has already left. Re-syncing on it is how accepting the
											 * `/credential` row closed the span that completion had just
											 * opened: the report said "the caret is at 5, inside the token"
											 * while the capture was already open at 6, so `syncCapture` read
											 * a caret move out of the span.
											 *
											 * Skipping it is not a caret move being ignored: the offset that
											 * arrives is the one this write is replacing, and the pending
											 * value is applied by the layout effect either way. If the DOM
											 * already agrees — a report about the caret we just set — the
											 * marker is retired here so the guard cannot outlive its write.
											 */
											const pending = pendingCaret.current;
											if (pending !== null) {
												if (field.selectionStart === pending)
													pendingCaret.current = null;
												return;
											}
											let selStart = field.selectionStart;
											let selEnd = field.selectionEnd;
											if (quoteSpans.length > 0) {
												const selDir = (field.selectionDirection ??
													"none") as SelectionDirection;
												const snapped = snapQuoteSelection(
													quoteSpans,
													selStart,
													selEnd,
													selDir,
												);
												if (snapped !== null) {
													field.setSelectionRange(
														snapped.start,
														snapped.end,
														snapped.direction,
													);
													selStart = snapped.start;
													selEnd = snapped.end;
												}
											}
											lastSelectionRef.current = {
												touched: true,
												start: selStart,
												end: selEnd,
											};
											setFieldSelection((prev) =>
												prev.start === selStart && prev.end === selEnd
													? prev
													: { start: selStart, end: selEnd },
											);
											setCaret(selStart);
											/*
											 * A CARET MOVE RE-SYNCS THE CAPTURE, and the origin says what a
											 * caret move may do: it may keep a latched arm, re-anchor it, and
											 * RE-OPEN a span the caret has returned to — but it may never ARM
											 * by itself. The TUI asks both questions at the same reactive
											 * (`watch_selection`), because a mouse click, an app-set
											 * selection and a completion's caret all move the caret with no
											 * caret key pressed: without the re-open, leaving and coming back
											 * left an armed token whose next typed character landed in
											 * PLAINTEXT; without the "may not arm" half, a click at the end of
											 * a restored draft would swallow the next paste.
											 */
											setCapture(
												syncCapture(
													captureRef.current,
													newMessage,
													selStart,
													"caret",
												),
											);
										}}
										onFocus={() => setFieldFocused(true)}
										onBlur={(e) => {
											setFieldFocused(false);
											lastSelectionRef.current = {
												touched: true,
												start: e.currentTarget.selectionStart,
												end: e.currentTarget.selectionEnd,
											};
										}}
										onKeyDown={
											inline.active
												? handleInlineKeyDown
												: handleComposerKeyDown
										}
										onPointerDown={() => {
											/*
											 * A CLICK INTO A BOX THAT CANNOT SEND lands on the reason (D4):
											 * ~32 users rage-clicked this field with nothing connected, and
											 * the field answered with a caret and nothing else. Typing stays
											 * allowed; the line under the box steps up to full ink so the
											 * click visibly reaches the explanation and its one-click fix.
											 */
											if (sendBlock) explainRefusedSend();
											/*
											 * "I am about to type here." An ask gate can advance while the
											 * user is on their way into this box, and the restore must not
											 * move them off it: the characters they type would reach
											 * nothing and the next `Space` would answer the next question
											 * (UX round 4, U13).
											 */
											composerPointerTouched = true;
											if (quoteSpans.length > 0) {
												setSelectingInField(true);
												selectingCleanupRef.current?.();
												const release = () => {
													setSelectingInField(false);
													window.removeEventListener("pointerup", release);
													window.removeEventListener("pointercancel", release);
													selectingCleanupRef.current = null;
												};
												window.addEventListener("pointerup", release);
												window.addEventListener("pointercancel", release);
												selectingCleanupRef.current = release;
											}
										}}
										onCopy={(event) => handleQuoteCopyOrCut(event, false)}
										onCut={(event) => handleQuoteCopyOrCut(event, true)}
										onDragOver={(event) => {
											if (isInputDisabled) return;
											if (
												draggingQuoteRef.current !== null ||
												event.dataTransfer?.types.includes(QUOTE_DRAG_MIME)
											) {
												event.dataTransfer.dropEffect = "move";
											}
										}}
										onDrop={(event) => {
											if (inline.active) {
												event.preventDefault();
												return;
											}
											if (isInputDisabled) return;
											const localDrag = draggingQuoteRef.current;
											if (localDrag !== null) {
												pendingQuoteDropRef.current = {
													fromSpan: localDrag,
													prevBuffer: newMessage,
													prevReplies: [...replies],
												};
												return;
											}
											const rawDrag =
												event.dataTransfer?.getData(QUOTE_DRAG_MIME) ?? "";
											if (rawDrag) {
												try {
													const parsed = JSON.parse(rawDrag) as {
														reply?: {
															text?: unknown;
															index?: unknown;
															sourceRecordId?: unknown;
														};
													};
													if (
														parsed?.reply &&
														typeof parsed.reply.text === "string" &&
														typeof parsed.reply.index === "number"
													) {
														pendingCrossDropReplyRef.current = {
															id: uuidv4(),
															text: parsed.reply.text,
															index: parsed.reply.index,
															...(typeof parsed.reply.sourceRecordId ===
															"string"
																? {
																		sourceRecordId: parsed.reply.sourceRecordId,
																	}
																: {}),
														};
													}
												} catch {
													// Ignore malformed drag payload.
												}
											}
										}}
										onPaste={inline.active ? undefined : handlePaste}
										rows={1}
										/*
										 * READ-ONLY, NOT DISABLED, and the difference is the caret — see the
										 * `isInputDisabled` declaration above. `disabled` blurs the field when
										 * it lands, which parks the caret on `document.body` and, on the
										 * `unavailable` arm, never gives it back on that panel; and a
										 * disabled textarea cannot be focused, selected or copied, so the
										 * reader cannot even retrieve the sentence they were writing from
										 * the state that just told them the conversation is gone.
										 *
										 * `aria-disabled` is what says the same thing to a screen reader now
										 * that the native attribute is gone: the field is still focusable
										 * and still readable, so the accessible name has to carry the
										 * refusal the ink step carries visually. It is undefined (absent)
										 * while the composer works, because `aria-disabled="false"` on a
										 * textarea that takes input is a statement about a state the user
										 * is not in.
										 *
										 * The refusal itself is enforced by the guard at the top of
										 * `handleComposerKeyDown`: `readOnly` suppresses the EDIT (no `input`
										 * event fires, so `onChange` never runs), but the keydown still
										 * arrives — so Enter would submit without that guard. Every other
										 * path that writes into this box or submits it carries the same
										 * predicate, and `aria-describedby` ties the pane's own sentence
										 * for the state to the control for as long as it refuses.
										 */
										readOnly={
											isInputDisabled || inline.review || inline.sending
										}
										/*
										 * The TEXTAREA's own attribute: it reports the refusal that keeps the
										 * box read-only, and nothing else. Round 5's U21 refusal is about
										 * SENDING, not typing ("typing stays allowed; the send is not"), so
										 * `noModel` must not appear here -- telling a screen reader the box
										 * is disabled while it accepts every keystroke is the same class of
										 * falsehood as a claim its surface cannot support, and
										 * `composer-refusal` pins exactly that.
										 */
										aria-disabled={isInputDisabled || undefined}
										aria-label={
											inline.active
												? inline.title
												: t("ui.chat.composer.message")
										}
										role="combobox"
										/*
										 * All THREE descriptions, space-separated as the attribute demands: the
										 * credential capture's notice while one is owed, the mention sentence while
										 * a reference points outside the workspace, and the pane's own sentence
										 * while the conversation this machine would answer is gone. `undefined`
										 * rather than an empty string when none applies, because an empty
										 * `aria-describedby` is a reference to nothing. The three are independent
										 * reasons to describe this box and any two of them can coincide, which is
										 * why they are JOINED rather than chosen between.
										 */
										aria-describedby={
											/*
											 * THE REFUSAL IS DESCRIBED RATHER THAN ANNOUNCED (UX round 1, U3).
											 * A screen reader in a refused box heard the value and "read-only,
											 * disabled" and never WHY: the pane's statement of the state is a `<p>`
											 * in the transcript with no programmatic tie to the control, and the
											 * placeholder that carries the short form is painted and announced
											 * only while the box is EMPTY - which is not the state this PR exists
											 * for. Joining the other notices' ids rather than choosing between
											 * them keeps each true at once; any two of the three can coincide.
											 *
											 * Named only for the `unavailable` arm, which is the one with a sentence
											 * in the pane to point at. The busy arm's band carries the state's own
											 * action (Stop agent) and has no pane sentence; it is also unreachable
											 * on a canonical pane (`currentJobId` is pinned to `null` there), so it
											 * gets no invented one. An id that resolves to nothing is ignored by
											 * assistive tech, which is what a composer mounted without a transcript
											 * (a story, a rig) gets.
											 *
											 * AND SO DOES THE SECRET CLOSURE'S SENTENCE: the box is paused
											 * with a draft in it — the one state the placeholder cannot reach
											 * (UX round 1, U2) — so its own element joins while it renders.
											 *
											 * NOT A LIVE REGION. An announcement was the alternative, and it was
											 * rejected: the state is already spoken by the transcript the reader is
											 * in, this box is focusable precisely so the reader can go there, and a
											 * polite region on every refusal is a second voice for one fact that
											 * cannot be verified without an AT in this environment.
											 */
											[
												hostNotice ? hostNotice.id : null,
												/*
												 * The host's blocked reason, while its band node is the
												 * only place it can be read (the box holds text, so the
												 * placeholder is not painted). Same condition as the node
												 * itself, so the reference cannot outlive its target.
												 */
												hostNotice?.blocksInput &&
												hostNotice.placeholder &&
												!hostNotice.statedByNode &&
												newMessage.trim().length > 0
													? HOST_BLOCKED_REASON_ID
													: null,
												credentialNotice ? CREDENTIAL_NOTICE_ID : null,
												secretClosureNotice ? SECRET_CLOSURE_NOTICE_ID : null,
												/*
												 * The queued ask's sentence, while it renders: the box stays
												 * usable in that state, so this is the one place a reader
												 * learns the secret has its own field before they type it.
												 */
												secretAsk && secretConfirm === null
													? SECRET_ASK_NOTICE_ID
													: null,
												outsideMentions > 0 ? MENTION_OUTSIDE_NOTICE_ID : null,
												unavailable ? MISSING_SESSION_NOTICE_ID : null,
												deliveryRemediesReachable
													? DELIVERY_REMEDIES_HINT_ID
													: null,
											]
												.filter(Boolean)
												.join(" ") || undefined
										}
										aria-expanded={slash.open || at.open}
										aria-controls={
											slash.open
												? slash.listId
												: at.open
													? at.listId
													: undefined
										}
										/*
										 * The active option comes from whichever list is OPEN, and the popups rule
										 * above guarantees only one is on top: handing both ids to one
										 * `aria-activedescendant` would name an element in a list the user is not
										 * looking at, which a screen reader announces as a row that does not exist.
										 */
										aria-activedescendant={
											(slash.open
												? slash.activeDescendantId
												: at.activeDescendantId) ?? undefined
										}
									/>
								</ComposerHighlight>
								{/*
								 * THE CHIPS, painted OVER the field's own glyphs.
								 *
								 * A sibling of `ComposerHighlight` inside the `relative isolate` wrapper, and
								 * therefore AFTER the textarea in the DOM once `#303` moved the field behind
								 * that wrapper's two layers. The order matters for two reasons and neither is
								 * cosmetic: a positioned element paints above an in-flow one whatever the tree
								 * order is (CSS 2.1 appendix E), so the chip is above the text either way -
								 * but the DOM order is what decides where a keyboard user meets its `x`, and a
								 * control that clears the reference the field holds belongs AFTER the field
								 * rather than as a stop on the way in. It also keeps the chip above the
								 * textarea's glyphs and below the popups that follow in this wrapper.
								 *
								 * It is a sibling rather than a child of `CredentialOverlay` so that the wash
								 * (which must stay UNDER the glyphs) and the chip (which must sit OVER them)
								 * can each take their own layer while measuring ONE mirror - this branch's
								 * own, which is what the run's rects come from; `#303`'s `ComposerHighlight`
								 * mirror carries the slash painting and is a different element.
								 *
								 * `onClear` is NULLED while the composer refuses input: the refusal on this
								 * base is `readOnly` rather than `disabled`, so a control painted over the box
								 * IS pressable in a state where every writer is refused, and the chip must not
								 * offer a verb the composer will not run. The gate is passed in from the same
								 * `isInputDisabled` the textarea and the other writers read, so there is one
								 * predicate rather than two.
								 */}
								<CredentialChipLayer
									small={isSmallView}
									text={newMessage}
									payloads={payloadsRef.current}
									capture={capture}
									mirrorRef={mirrorRef}
									fieldRef={textareaRef}
									onClear={isInputDisabled ? null : clearCredential}
									/*
									 * R4-5: when the clip rule drops the chip whose control held
									 * focus, the keyboard needs a home - and this composer has
									 * exactly one place that gives it back (`focusInput`, the
									 * pointer gate's reset included).
									 */
									onControlUnmounted={focusInput}
								/>
								<QuoteChipLayer
									small={isSmallView}
									text={newMessage}
									spans={quoteSpans}
									mirrorRef={quoteMirrorRef}
									fieldRef={textareaRef}
									fieldSelection={fieldSelection}
									fieldFocused={fieldFocused}
									selectingInField={selectingInField}
									isInputDisabled={isInputDisabled}
									onClear={isInputDisabled ? null : handleClearQuoteChip}
									onSelectCaret={handleSelectQuoteCaret}
									onSelectSpan={handleSelectQuoteSpan}
									onDragStartQuote={(span) => {
										draggingQuoteRef.current = span;
									}}
									onDragEndQuote={() => {
										draggingQuoteRef.current = null;
										pendingQuoteDropRef.current = null;
									}}
									onControlUnmounted={focusInput}
								/>
							</div>
							{/*
							 * THE LANE, from the PRESS (design round 1 D2, round 3 D14; QA round 3
							 * Q-1). The press is answered before the recorder exists - the
							 * microphone acquisition is the one genuinely slow part of the click
							 * path (830 ms cold on this fleet, past two minutes under swap
							 * exhaustion) - and the answer used to be a separate one-line row
							 * that grew the card, after which the lane grew it AGAIN at handover:
							 * the field jumped twice per press. Here the SAME block that the take
							 * will occupy opens at once, at its final height, with "Starting
							 * recording" in its label row, and the handover to recording swaps
							 * the words and starts the waveform without moving anything. So a
							 * press costs ONE height change, the lane's own (84px, `composer-
							 * slots-proof.mjs` asserts the preparing and recording heights are
							 * equal), and in the bottom-anchored chat band the controls row does
							 * not move at all. It is not 0px: a press that adds a lane to the
							 * card cannot be free, and the claim that it was is retired.
							 *
							 * NOT IN THE CONTROLS ROW and not an overlay (design round 2, D9):
							 * as a flex item it grew the 68px cluster and pushed Send past the
							 * card's edge, and as an overlay it painted over the readings.
							 *
							 * The block carries a status and no control, so the pointer map does
							 * not move. Its words are a live region (`<output>`), and the ring on
							 * the mic's busy face is the surface's one indeterminate element.
							 */}
							{(isRecording || (isPreparing && micControlShown)) && (
								<AudioRecordingIndicator
									isRecording={isRecording}
									isPaused={isPaused}
									elapsedSeconds={dictationElapsedSeconds}
									silenceSkippedSecs={dictationSilenceSkippedSecs}
									stream={
										isRecording
											? (recordingStreamRef.current ??
												mediaRecorderRef.current?.stream ??
												null)
											: null
									}
									preparingLabel={
										!isRecording && isPreparing
											? isSmallView
												? t("ui.chat.composer.starting")
												: t("ui.chat.composer.starting_recording")
											: null
									}
									sendsNow={slotB.role === "send-recording" && slotB.enabled}
								/>
							)}
							{isTranscribing && (
								<div
									data-transcribing-indicator=""
									className="mt-1 flex items-center gap-2 px-2 [min-height:1.5rem]"
								>
									<span className="font-medium text-body-sm text-ink-muted">
										{t("ui.chat.composer.processing_audio")}
									</span>
									{/*
									 * ONE LIVE ELEMENT FOR A SEND-RECORDING WAIT (design D13): slot A
									 * already spins for it, so the caption is words only there. A plain
									 * dictation has no spinner in the row and keeps its waveform.
									 */}
									{sendRecordingPhase === "idle" && <WaveformAnimation />}
								</div>
							)}
							{/*
							 * THE OFFER, in the slot the transcribing row vacates (#1087).
							 *
							 * The toast names the fault and the action; this row exists because a
							 * toast cannot carry the control those words point at, and the take it
							 * would spend is already in hand - one press, no re-recording. It is a
							 * row rather than a toast action because a toast dismisses and the
							 * take does not: the offer has to last as long as the recording does.
							 *
							 * It renders only once the attempts are spent (`!isTranscribing`), so
							 * the row never appears while a send is still in flight.
							 */}
							{/*
							 * The durable settings changes still applying (or failed) for this
							 * session: their own line, in the dictation row's slot and register,
							 * because the control row below is one line that cannot hold a
							 * sentence with buttons (see `settings-intent-chips.tsx`).
							 */}
							{sessionStatus?.settingsIntents && (
								<SettingsIntentChips
									{...sessionStatus.settingsIntents}
									restoreFocus={() => textareaRef.current?.focus()}
								/>
							)}
							{voiceLockNotice !== null &&
								(voiceLockNotice.kind === "warning" || !isTranscribing) && (
									<div
										data-voice-lock-notice={voiceLockNotice.kind}
										role={
											voiceLockNotice.kind === "warning" ? "alert" : "status"
										}
										className={cn(
											"mt-1 flex items-center gap-2 rounded-md px-2 py-1 text-body-sm",
											voiceLockNotice.kind === "warning"
												? "border border-warning-border bg-warning-wash text-ink"
												: "text-ink-muted",
										)}
									>
										{voiceLockNotice.kind === "warning" && (
											<CircleAlert
												aria-hidden="true"
												className="size-3.5 shrink-0 text-warning"
											/>
										)}
										<span className="min-w-0 flex-1">
											{voiceLockNotice.message}
										</span>
										<Button
											type="button"
											variant="ghost"
											size="icon-sm"
											aria-label={t("ui.common.actions.dismiss")}
											onClick={() => setVoiceLockNotice(null)}
										>
											<X aria-hidden="true" className="size-3.5" />
										</Button>
									</div>
								)}
							{dictationFailure !== null &&
								!isTranscribing &&
								audioBlob !== null && (
									<DictationTakeRow
										message={dictationFailure.message}
										retry={dictationFailure.retry}
										onRetry={retryDictation}
										onDiscard={discardDictation}
									/>
								)}
							<div data-lo-composer-rail="" className="composer-dock-rail">
								<Tooltip content={t("ui.chat.composer.attach_file")}>
									<span>
										<Button
											variant="ghost"
											size={isSmallView ? "icon-sm" : "icon"}
											className={COMPOSER_UTILITY_BUTTON}
											onPointerDown={holdCaretOnRefusedPress}
											onClick={handleAttachFile}
											aria-label={t("ui.chat.composer.attach_file")}
											data-tour-tag="chat-input-attach-file-button"
											disabled={
												!!paidDraft ||
												Boolean(inline.active) ||
												isInputDisabled ||
												isRecording ||
												isTranscribing
											}
										>
											<Plus aria-hidden="true" />
										</Button>
									</span>
								</Tooltip>

								<div className="composer-dock-pickers">
									{/* Keep one flex group, but a separate portal target so a
									    late-mounted reading never appends after Approvals in Tab order. */}
									<div
										className="composer-dock-picker-host contents"
										ref={setComposerPickerHost}
									/>
									{slashSessionId && sessionStatus && !sessionStatus.draft ? (
										<ErrorBoundary fallback={null}>
											<ApprovalModePicker sessionId={slashSessionId} />
										</ErrorBoundary>
									) : null}
								</div>
								<div
									data-lo-composer-controls={true}
									onFocus={() => {
										clusterHadFocusRef.current = true;
									}}
									onBlur={(event) => {
										// A removed button reports a disconnected target; a user
										// who tabbed or clicked away reports a mounted one.
										if (event.target.isConnected) {
											clusterHadFocusRef.current = false;
										}
									}}
									className="ms-auto flex shrink-0 items-center gap-1"
								>
									{slotPause !== null && (
										<Tooltip
											key="pause-toggle"
											content={
												slotPause === "resume"
													? t("ui.chat.composer.resume_recording")
													: t("ui.chat.composer.pause_recording")
											}
										>
											<span>
												<Button
													data-composer-slot="pause"
													variant="ghost"
													size={isSmallView ? "icon-sm" : "icon"}
													type="button"
													className={COMPOSER_UTILITY_BUTTON}
													aria-pressed={slotPause === "resume"}
													onClick={() => {
														if (slotPause === "resume") handleResumeRecording();
														else handlePauseRecording();
													}}
													aria-label={
														slotPause === "resume"
															? t("ui.chat.composer.resume_recording")
															: t("ui.chat.composer.pause_recording")
													}
												>
													{slotPause === "resume" ? (
														<Play aria-hidden="true" />
													) : (
														<Pause aria-hidden="true" />
													)}
												</Button>
											</span>
										</Tooltip>
									)}
									{slotC === "confirm" && (
										<Tooltip
											key="confirm"
											content={t("ui.chat.composer.insert_transcript_hint")}
										>
											<span>
												<Button
													data-composer-slot="c"
													variant="ghost"
													size={isSmallView ? "icon-sm" : "icon"}
													type="button"
													className={cn(
														"text-success hover:bg-success-wash hover:text-success active:bg-success-wash active:text-success",
														confirmArming && "opacity-72",
													)}
													onClick={(event) => {
														if (ignoreConfirmPress(event.detail)) return;
														handleConfirmRecording();
													}}
													aria-label={t("ui.chat.composer.insert_transcript")}
													/*
													 * NO `disabled` HERE, and NOT gated on the composer's refusal either
													 * (the refusal contract's own test forbids that gate anywhere in this
													 * file - see composer-refusal.test.mjs): the control must stay
													 * pressable while a recording exists, including in a box that refuses
													 * input, because the alternative is a live microphone nothing can
													 * stop. The handler's own guard keeps it safe (a press with nothing
													 * recording is a no-op).
													 */
												>
													<Check aria-hidden="true" />
												</Button>
											</span>
										</Tooltip>
									)}
									{(slotA === "mic" || slotA === "mic-preparing") &&
										micControlShown && (
											<Tooltip
												key="mic"
												content={
													<ShortcutText
														text={
															isPreparing
																? t("ui.chat.composer.starting_recording")
																: !canEnableRecordingFeature
																	? recordingUnavailableReason
																	: voiceBlocksDictation
																		? (dictationOff ?? "")
																		: (() => {
																				const hint = recordingHintParts(
																					shortcutText,
																					resolvePushToTalkBinding()?.label ??
																						null,
																				);
																				return hint === null
																					? t(
																							"ui.chat.composer.start_recording",
																						)
																					: t(
																							"ui.chat.composer.start_recording_hint",
																							{
																								shortcut: isolateLtr(
																									hint.shortcut,
																								),
																								pushToTalk: hint.pushToTalk,
																							},
																						);
																			})()
														}
													/>
												}
											>
												<span>
													<Button
														data-composer-slot="a"
														variant="ghost"
														size={isSmallView ? "icon-sm" : "icon"}
														className={cn(
															COMPOSER_UTILITY_BUTTON,
															/*
															 * THE DIMMED FACE OF A REFUSAL THAT KEEPS ITS TOOLTIP (spec §3):
															 * `aria-disabled` carries the state and the ink step matches the
															 * ghost variant's own `disabled:` line, so a voice-blocked mic and a
															 * feature-unavailable one read the same - the reason in the tooltip
															 * is what differs, and it is the one that says what to do.
															 */
															"aria-disabled:text-ink-disabled aria-disabled:cursor-not-allowed aria-disabled:hover:bg-transparent aria-disabled:hover:text-ink-disabled aria-disabled:active:bg-transparent aria-disabled:active:text-ink-disabled",
														)}
														onPointerDown={holdCaretOnRefusedPress}
														onClick={handleStartRecording}
														aria-label={t("ui.chat.composer.start_recording")}
														aria-disabled={voiceBlocksDictation || undefined}
														/*
														 * BUSY IS ITS OWN FACE (operator feedback via Aida,
														 * 2026-10-01): while the recorder is being acquired the
														 * control shows the acknowledgment instead of the mic glyph.
														 * It is NOT disabled while it does (design round 1, D1) -
														 * the handler's own guard is what refuses a second press,
														 * and the hold contract reaches the same handler without
														 * consulting `disabled` at all. The label stays "Start
														 * recording" - the control IS still the start control, and
														 * `aria-busy` plus the captioned line in this row carry the
														 * state.
														 * carry the state; the reader that keys on this label
														 * (`scripts/renderer-driver.mjs`, the mini-view scene)
														 * keeps resolving it.
														 */
														aria-busy={isPreparing || undefined}
														/*
														 * `isLoading` IS NOT A TERM HERE (the operator's report): the
														 * composer's own writability is `isInputDisabled`, and a send in
														 * flight does not make this box unwritable - mid-turn messages
														 * ride the steer path, and dictation is a state OF this box. The
														 * old term closed the control for the whole admit-to-first-answer
														 * window while the box itself stayed writable; the manager's own
														 * gate (the registration below) carries the same correction.
														 *
														 * `isPreparing` IS NOT A TERM EITHER (design round 1, D1):
														 * disabling the control during the acknowledgment made the one
														 * control the user just pressed go inert on a 32px target, and it
														 * was redundant besides - a second press inside the acquisition
														 * is refused by the handler's own `recordingAttemptRef` guard,
														 * which is the door the hold contract reaches the same callback
														 * through and which `disabled` never covered anyway. `aria-busy`
														 * is what says the control is working, so no gate is needed to
														 * say it twice.
														 */
														disabled={
															isInputDisabled || !canEnableRecordingFeature
														}
													>
														{isPreparing ? (
															/*
															 * ONE RING ON THIS SURFACE (design round 1, D3): this is the composer's only
															 * indeterminate element - the caption in the row beside it is words - which is
															 * branding § 5's "one such element per surface". The track's ROLE is fixed in
															 * `Spinner` itself rather than patched here, and that is measured: a call-site
															 * `border-control` flattens this ring's accent quadrant (tailwind-merge merges
															 * the track and the quadrant as one border colour), so the ring came back
															 * `#837c6d` on both sides - a circle with nothing visibly rotating in it.
															 */
															<Spinner size="sm" />
														) : (
															<Mic aria-hidden="true" />
														)}
													</Button>
												</span>
											</Tooltip>
										)}
									{slotA === "spinner" && (
										/*
										 * THE MIC'S OWN PRESS POINT WHILE A TAKE IS BEING TRANSCRIBED, or
										 * its words are going out as a message: inert and busy rather than
										 * a live mic, so a second press cannot start a new take over the one
										 * in flight. `aria-disabled`, never `disabled`, so focus stays.
										 */
										<Button
											key="spinner"
											data-composer-slot="a"
											variant="ghost"
											size={isSmallView ? "icon-sm" : "icon"}
											type="button"
											className="text-ink-dim"
											aria-busy={true}
											aria-disabled={true}
											aria-label={t("ui.chat.composer.processing_audio")}
											onClick={(event) => event.preventDefault()}
										>
											<Spinner size="sm" />
										</Button>
									)}
									{slotA === "cancel" && (
										<Tooltip
											key="cancel"
											content={t("ui.chat.composer.cancel_recording_hint")}
										>
											<span>
												<Button
													data-composer-slot="a"
													variant="ghost"
													size={isSmallView ? "icon-sm" : "icon"}
													type="button"
													className={cn(
														// Keep the destructive cue on the glyph until interaction.
														"text-danger hover:bg-danger-wash hover:text-danger active:bg-danger-wash active:text-danger",
														cancelArming && "opacity-72",
													)}
													onClick={(event) => {
														// A reflex press right after the row flips to recording
														// would discard a take the user just began.
														if (ignoreCancelPress(event.detail)) return;
														handleCancelRecording();
													}}
													aria-label={t("ui.chat.composer.cancel_recording")}
													// NO `disabled`: cancelling is the mic's own off switch and must work
													// even where the box refuses input.
												>
													<X aria-hidden="true" />
												</Button>
											</span>
										</Tooltip>
									)}
									{/*
									 * THE WAVE TOGGLE (spec §1): the two input modes sit together -
									 * dictation, then voice - and Send stays last and rightmost.
									 * Hidden on a draft and without `features.voice`, exactly as the
									 * header toggle was.
									 */}
									<ComposerVoiceButton
										sessionId={voiceSessionId}
										isSmallView={isSmallView}
									/>
									{(slotB.role === "send-recording" ||
										slotB.role === "send-recording-busy") && (
										<Tooltip
											key="send-recording"
											content={t("ui.chat.composer.send_recording_hint")}
										>
											<span>
												<Button
													data-composer-slot="b"
													variant="primary"
													size={isSmallView ? "icon-sm" : "icon"}
													type="button"
													className={cn(
														"rounded-full disabled:bg-ink/8",
														// The held face after the press keeps the same footprint, and
														// STATIC - slot A carries this wait's one spinner (design
														// round 1, D1).
														(slotB.role === "send-recording-busy" ||
															slotBArming) &&
															"opacity-72",
													)}
													aria-busy={
														slotB.role === "send-recording-busy" || undefined
													}
													aria-disabled={
														slotB.role === "send-recording-busy" || undefined
													}
													/*
													 * THE SAME REFUSAL AS SEND: no provider or model disables it and
													 * the press explains why (the caret-holding press handler), so
													 * the two controls cannot disagree about a refused send.
													 */
													onPointerDown={holdCaretOnSendPress}
													onClick={(event) => {
														// Inert while held, without `disabled`: focus stays on the
														// control that was pressed.
														if (slotB.role === "send-recording-busy") return;
														if (ignoreSlotBPress(event.detail)) return;
														handleSendRecording();
													}}
													// The held face keeps the primary disc (design D1: reduced emphasis, not
													// a disabled grey) and is inert through `aria-disabled` and the click
													// guard above, so it never drops focus.
													disabled={
														!slotB.enabled &&
														slotB.role !== "send-recording-busy"
													}
													aria-label={
														aside !== null && !awaitingAnswer
															? t("ui.chat.composer.ask_aside")
															: t("ui.chat.composer.send_recording")
													}
												>
													{/* The idle Send's own glyph: one icon for one press point. */}
													<ArrowUp aria-hidden="true" strokeWidth={2.25} />
												</Button>
											</span>
										</Tooltip>
									)}
									{slotB.role === "connecting" && (
										/*
										 * THE SLOT'S HELD FACE while a send goes out, from the press until
										 * the submit settles. The box empties on admission, so without this
										 * the slot would flip to Stop under the finger that just pressed
										 * Send - and a double click would interrupt the run it just started.
										 * Inert (`aria-disabled`, never `disabled`, so focus stays).
										 */
										<Button
											key="connecting"
											data-composer-slot="b"
											variant="secondary"
											size={isSmallView ? "icon-sm" : "icon"}
											type="button"
											aria-busy={true}
											aria-disabled={true}
											aria-label={t("ui.chat.composer.placeholder.sending")}
											onClick={(event) => event.preventDefault()}
										>
											<Spinner size="sm" />
										</Button>
									)}
									{(slotB.role === "stop" || slotB.role === "stop-busy") &&
										canonicalStop && (
											/*
											 * THE STOP IS THE ICON-ONLY RED SQUARE IT WAS BEFORE THE
											 * REDESIGN (operator report, 2026-09-26).
											 *
											 * The redesign relabelled it - a `surface` control with a
											 * `border-control` edge, the word `Stop` and a visible `Esc` cap
											 * (§G3, U3) - and the operator's verdict was that the row it sits
											 * in is now over-full: the label and cap crowded a row that
											 * already carries five other items, and at their window width the
											 * cap read as a fragment clipped under this button. Restored: the
											 * bare `danger` square, `icon-sm`/`icon` like its `Stop agent`
											 * sibling above.
											 *
											 * WHAT THE LABEL'S REMOVAL KEEPS, deliberately, because an
											 * icon-only destructive-adjacent control is worse than a
											 * labelled one when it loses them: `aria-label="Stop"` is the
											 * button's accessible NAME, `aria-keyshortcuts="Escape"` still
											 * states the key binding to assistive tech, and the tooltip
											 * still says both in words. The VISIBLE cap is what went, not
											 * the binding.
											 */
											<Tooltip
												key="stop"
												content={
													controlHints?.stop ??
													t("ui.chat.composer.stop_work_hint")
												}
											>
												<span>
													<Button
														data-composer-slot="b"
														variant="danger"
														size={isSmallView ? "icon-sm" : "icon"}
														type="button"
														onClick={(event) => {
															// Stop-busy is inert, and a reflex press inside the guard
															// window after Stop ARRIVES in the slot is ignored (pointer
															// only; Esc and the keyboard are instant).
															if (slotB.role === "stop-busy") return;
															if (ignoreSlotBPress(event.detail)) return;
															canonicalStop.onStop();
														}}
														aria-label={t("ui.chat.composer.stop")}
														aria-keyshortcuts={
															controlHints?.stopKeyshortcuts === undefined
																? "Escape"
																: (controlHints.stopKeyshortcuts ?? undefined)
														}
														/*
														 * THE PRESSED HOLD (design round 2, D6). While the press
														 * window is live the square wears the `danger` variant's own
														 * pressed composite - the exact three classes on the
														 * variant's `active:` line, applied by ATTRIBUTE rather than
														 * `:active` because the hold must outlive the pointer (an
														 * Escape press leaves it elsewhere entirely), and the two
														 * frames measured byte-identical rest-vs-pending without
														 * it. `button.tsx`'s header documents the composite as two
														 * authored roles (`danger-wash`, `danger`), not a new one,
														 * and it is deliberately NOT the `disabled:` line: the
														 * control is engaged, not unavailable - still focusable,
														 * still named `Stop`, announced busy to assistive tech.
														 * The glyph stays the `Square`; the rung already carries
														 * the spinner a second one would duplicate.
														 */
														data-stopping={
															canonicalStop.stopping === true
																? "true"
																: undefined
														}
														aria-busy={
															canonicalStop.stopping === true ? true : undefined
														}
														className={cn(
															"data-[stopping]:border-danger data-[stopping]:text-ink data-[stopping]:bg-[color-mix(in_oklab,var(--color-danger-wash)_80%,var(--color-danger))]",
															// A Stop that arrived because a SEND flipped the slot ignores a pointer
															// press for ~500 ms; the ramp says so (opacity, never `disabled`).
															slotBArming && "opacity-72",
														)}
													>
														<Square aria-hidden="true" />
													</Button>
												</span>
											</Tooltip>
										)}
									{isLoading && currentJobId && (
										<Tooltip content={t("ui.chat.composer.stop_agent")}>
											<span>
												<Button
													variant="danger"
													size={isSmallView ? "icon-sm" : "icon"}
													type="button"
													onClick={() => onCancelJob?.(currentJobId)}
													aria-label={t("ui.chat.composer.stop_agent")}
												>
													<Square aria-hidden="true" />
												</Button>
											</span>
										</Tooltip>
									)}
									{(slotB.role === "send" || slotB.role === "steer") &&
										!(isLoading && currentJobId) && (
											<Tooltip
												key={slotB.role}
												content={
													/*
													 * THE VERB FOLLOWS THE DESTINATION (UX round 1, U5). While an aside is
													 * attached this press asks the aside and not the conversation, and the
													 * control said "Send message" on both — so a screen-reader user got no
													 * routing cue at all once the placeholder, the only one there was, was
													 * gone on the first keystroke. The label is the one cue that survives
													 * typing, because it is attached to the control the press uses.
													 *
													 * AND THE DESTINATION IS THE GATE'S WHILE ONE IS PENDING (agent review
													 * round 5, R5-3). A pending `ask` gate is answered by the very same press
													 * — `chat-page.tsx` resolves it before it looks for an aside — and the
													 * placeholder already says so ("Answer the question above", which is
													 * `composerPlaceholder`'s own order: gate, then aside). The control named
													 * the aside in that state, which is the one thing this control exists not
													 * to do.
													 */
													inline.preferences
														? t(
																"ui.chat.canonical.inline_ui.reply.send_answers",
															)
														: aside !== null && !awaitingAnswer
															? t("ui.chat.composer.ask_aside")
															: slotB.role === "steer"
																? /* Stop is the same slot as Send, so while text is typed the
															     pointer has no Stop: the tooltip is where Esc is said —
															     in the host's words when it has its own (D1). */
																	(controlHints?.steer ??
																	t(steerHintKey(busyDefaultMode)))
																: t("ui.chat.composer.send_message")
												}
											>
												<span>
													{/*
													 * AND NOT `isLoading` ANY MORE (review round 2, U6). While a
													 * send is in flight this control used to be DISABLED, so a
													 * second press did nothing at all: 3.5 s of DOM sampling found
													 * no line and no state change, and the affordance that exists to
													 * answer that press - the pane's send lock, "Your last message
													 * is still sending." - was unreachable from the one control the
													 * user would reach for. The refusal is the STORE's
													 * (`admitChatDraft` returns without admitting while `pending`)
													 * and the LINE is the pane's, so the press has to be delivered
													 * to them rather than swallowed here. `isInputDisabled` stays:
													 * a box that refuses input is a different fact.
													 *
													 * Spec § 6: with nothing connected (`noProvider`) Send is
													 * disabled by COLOUR STEP. It used to be enabled and answered
													 * the press with a backend refusal, which taught the user that
													 * the app half-works (QA round 1 Q7). Typing stays allowed: the
													 * box is where the failure is explained. The note sits here,
													 * not inside `disabled`, so the Button's own attributes stay
													 * one short block (interrupt-control.test.mjs reads the size
													 * expression within a fixed window of its aria-label).
													 *
													 * The note sits ABOVE the element rather than inside its
													 * attribute list on purpose: `interrupt-control.test.mjs`
													 * reads this control's `size` expression out of the 400
													 * characters before its label, and prose between the two
													 * pushed that expression out of the window - a pin that
													 * failed by naming the size rather than the comment.
													 */}
													<Button
														data-composer-slot="b"
														variant="primary"
														size={isSmallView ? "icon-sm" : "icon"}
														type="submit"
														onPointerDown={holdCaretOnSendPress}
														disabled={!slotB.enabled}
														title={cloudImagesReason ?? undefined}
														aria-description={cloudImagesReason ?? undefined}
														className="rounded-full disabled:bg-ink/8"
														aria-label={
															inline.preferences
																? t(
																		"ui.chat.canonical.inline_ui.reply.send_answers",
																	)
																: aside !== null && !awaitingAnswer
																	? t("ui.chat.composer.ask_aside")
																	: t("ui.chat.composer.send_message")
														}
													>
														<ArrowUp aria-hidden="true" strokeWidth={2.25} />
													</Button>
												</span>
											</Tooltip>
										)}
								</div>
							</div>
						</div>
					</div>
				</div>
				{/*
				 * The two lines main's lane put under the box: the connect line for a
				 * conversation with no provider, and the model/provider refusal's hint.
				 * The rest of that lane's block - the tip row, the chips and the connect
				 * card - lives in the splash above, where this branch's rework moved it
				 * (the card takes the chips' slot there); the two mirrors main kept for a
				 * centred band are dropped with the centring they existed for.
				 */}
				{/*
				 * ONE LINE FOR EVERY "CANNOT SEND" STATE, ALWAYS VISIBLE WHILE IT HOLDS
				 * (D4, onboarding friction 2026-11). It replaces two lines: the
				 * no-provider line (non-empty chats only) and the five-second hint a
				 * refused press raised as plain text - the text users rage-clicked,
				 * because it named a fix and was not one. The line carries the fix as a
				 * control, shows on the empty chat too (the connect card above is not
				 * where the user is typing), and a refused press or a click into the box
				 * steps it to full ink (`noProviderHint`) instead of making it appear.
				 */}
				{/*
				 * EXCEPT the plain no-provider block on the empty chat (design round 1,
				 * D3): the connect card above already offers "Connect a provider" there,
				 * and a second identical button 240 px lower made three calls to action
				 * where activation is decided. Base's guard, restored for that one
				 * block; no-model, offline, a local runtime not yet the default and every
				 * non-empty chat keep the line.
				 */}
				{sendBlock && !(sendBlock === "no_provider" && showEmptyChatPrompt) ? (
					<div className={cn("mt-2", CHAT_MEASURE)}>
						<SendBlockedLine
							block={sendBlock}
							emphasis={noProviderHint}
							cue={refusedPresses}
							local={localSelection}
							onChooseModel={chooseModelFromComposer}
						/>
					</div>
				) : null}
			</form>
		);

		return (
			<div
				className={cn(
					// No ground of its own: this band inherits the chat column's, so
					// the two cannot drift apart. That invariant is the requirement,
					// not the role it names. It was written as `bg-surface` to MATCH a
					// column that was also `surface`, and the reason was sound - a
					// band painted on a different ground from its column reads as a
					// hole punched through the panel to the page behind it, and on an
					// empty chat this band holds the greeting, the composer and the
					// suggestion chips, so it covers most of the column (the reported
					// "large empty space with the wrong background colour"). Naming
					// the ground instead of the relationship is what went stale: the
					// column is `canvas` now, because it is the working surface (see
					// chat-content.tsx), and a hardcoded `bg-surface` here would have
					// re-opened that hole in reverse. The composer box keeps its own
					// `border-control` edge (floored at 3:1 on all four grounds), so
					// it stays legible whatever ground the band sits on.
					//
					// `shrink-0` alone: `grow` on the same element contradicted it and
					// became actively harmful once the transcript stopped declaring
					// `h-full`, because the band would then claim the column's free
					// space instead of leaving it to the transcript.
					//
					// That reasoning holds ONLY while a transcript exists to leave the
					// space to. With no messages there is nothing above this band but
					// an empty scroller, and `shrink-0` then pinned the greeting,
					// composer and chips to the bottom of the column under a large dark
					// void -- the operator's report. So the vertical behaviour is
					// conditional on the same fact that decides which content renders:
					// empty means `grow` (claim the column; the splash above the docked
					// composer centres the greeting and chips in it), non-empty means
					// `shrink-0` (natural height at the bottom).
					// The transcript yields its own `grow` on the same condition, so the
					// two never split the free space between them.
					//
					// `data-lo-composer-band` is the band's stable identity. The
					// slash-popup guard in scripts/canonical-chat.test.mjs used to find
					// this element by `shrink-0 + bg-surface`, which the conditional
					// below makes state-dependent; an attribute that does not move with
					// the layout is what keeps that guard aimed at the band.
					//
					// NO `max-height` and NO `overflow` on this element, deliberately.
					//
					// `shrink-0` inside a now-`overflow-hidden` column really is
					// unbounded, and round 1 bounded it here with `max-h-[70%]` plus
					// `overflow-y-auto`. The bound was right and the scroller was a
					// blocker (round 2, R1): the slash popup is `absolute bottom-full`
					// inside this band and is not portaled, so a vertical clipping
					// context here erased it -- 8/8 hit-testable rows to 0/8 with an
					// ordinary transcript, and unrecoverable by scrolling because
					// `bottom-full` puts the overflow above the scroller's origin
					// (`scrollHeight === clientHeight`, so `maxScroll` is 0).
					//
					// What decides that is the BAND'S height, not the window's: on an
					// empty chat the greeting and chips make the band tall enough to
					// contain the popup, which is why the defect hid from a check that
					// only looked at the empty screen.
					//
					// The bound now lives on the previews inside the composer box, which
					// are the only unbounded content and are SIBLINGS of the popup, so
					// the band ends up bounded (377px at every load measured) without
					// any ancestor of the popup clipping. Do not re-add a bound here:
					// cap whatever new content grows, where it grows.
					CHAT_COLUMN_CONTAINER,
					/*
					 * NO `justify-center`: the band is a column whose LAST child is the
					 * composer's foot, and it is bottom-anchored in every state. On an empty
					 * chat the splash above the foot takes the free height (`grow`) and centres
					 * its own group inside it; the foot does not move. See the splash's comment
					 * for why that is the whole of §G2's "the first send moves nothing".
					 */
					"flex w-full flex-col items-center",
					/*
					 * The empty-chat band CLAIMS the column; every other state is natural
					 * height at the bottom. `isHydrating` is the third case and the reason
					 * this line is not simply `messages.length === 0`.
					 *
					 * A switch mounts this panel before the snapshot arrives, so the first
					 * frames have no messages - and taking the empty-chat band put the
					 * composer in the middle of the window (measured: composer top edge
					 * 468px -> 736px, 30% of a 900px window, when the transcript landed).
					 * "There is nothing here" is a CLAIM, and the hydration window is
					 * exactly the state where the app does not know it yet; the composer is
					 * therefore bottom-anchored at its settled geometry while hydrating, and
					 * the placeholder that stands in for the transcript is rendered where the
					 * transcript will be (`canonical-transcript.tsx`) rather than in this
					 * band. A switch into a session that really is empty is the only case
					 * that then moves, and that is the honest move.
					 */
					bandCentred ? "min-h-0 grow" : "shrink-0",
					/*
					 * NO TRANSITION ON THE BAND'S LAYOUT, stated because reduced motion
					 * otherwise adds one (QA round 1, Q3). The global cap in
					 * styles/index.css sets `transition-duration: 0.01ms` on EVERY element,
					 * and an element that declares no transition still has the initial
					 * `transition-property: all` - so under the cap `grow` -> `shrink-0`
					 * became a 0.01 ms transition, and a transition paints its START value
					 * for one frame: the first send's frame laid the transcript out
					 * against the greeting band (the echo 104 px up, under the header),
					 * then dropped it into place. `transition-none` keeps the first frame
					 * the final one; the band has no motion of its own to lose.
					 */
					"transition-none",
					// The horizontal inset is the SHARED one and is the same at every
					// width, because it is half of a shared edge: see
					// `CHAT_COLUMN_INSET`. Only the VERTICAL padding compacts in the
					// small view -- vertical space is what a short window is short of,
					// and compacting it moves no edge the transcript also owns.
					ownGutter ? undefined : CHAT_COLUMN_INSET,
					isSmallView ? "pb-1 pt-0.5" : "pb-4 pt-2",
				)}
				data-lo-composer-band={true}
				ref={setBand}
				/*
				 * THE DROP TARGET, on the band rather than on the box (issue #789).
				 *
				 * The band is the region a person aims at - the box, its previews, its
				 * toolbar, the tip - so a drop anywhere over the composer is taken, and a
				 * drop that lands on the box's own border or padding is not the one
				 * placement that works. The handlers are declared beside each other in
				 * the component body; `handleComposerDragOver`'s comment carries why the
				 * `preventDefault` there is the core of the fix.
				 */
				onDragOver={inline.active ? undefined : handleComposerDragOver}
				onDragLeave={handleComposerDragLeave}
				onDrop={
					inline.active ? (event) => event.preventDefault() : handleComposerDrop
				}
			>
				{/*
				 * THE SPLASH: the greeting, the chips and the tip, centred in the height
				 * the COMPOSER DOES NOT USE - with the composer already docked below it
				 * (§G2, §H).
				 *
				 * THE DEFECT THIS SHAPE REMOVES. The band used to centre ONE group -
				 * greeting, composer and chips together - with `grow` + `justify-center`,
				 * while a conversation anchors the composer at the foot. So the first
				 * send moved the box the user had just typed in: measured on the running
				 * app, the composer's top edge went y393 -> y774 at 1380x900 and
				 * y227 -> y474 at 800x600, the column's width unchanged. Now the composer
				 * is the band's LAST child in every state and the band is bottom-anchored,
				 * so its box is the same box before and after the first message; only the
				 * splash above it goes, and the transcript takes that height instead.
				 *
				 * TWO ELEMENTS, NOT ONE, and the split is arithmetic. The outer one takes
				 * the free height (`grow`) and centres; the inner one is the GROUP, sized
				 * by its content, and it is what the suggestion cap measures (`splash`).
				 * A `grow` element's box is the free height, not its content, so measuring
				 * the outer one would put the whole void into the cap's fixed budget and
				 * cap the chips away.
				 *
				 * ALWAYS RENDERED, only its classes change, for the reason the old single
				 * wrapper was (QA round 1, Q4): a column crossing `isSmallView` flips the
				 * prompt, and swapping the element type at this position would remount
				 * the siblings' subtree. `grow` rides `bandCentred` rather than the prompt
				 * so an empty chat in a narrow column still docks the composer at the
				 * foot with nothing drawn above it.
				 *
				 * THE MIRRORS ARE GONE WITH THE CENTRING (UX round 4's U16 device). They
				 * existed because a line added above the box moved a centred group by
				 * half the line; a bottom-anchored box does not move when anything above
				 * it grows - the splash yields instead, exactly as the transcript does in
				 * a conversation.
				 *
				 * Focus order follows the DOM: the chips now precede the composer, so a
				 * Shift+Tab from the box reaches them, which matches where they are drawn.
				 */}
				<div
					data-lo-composer-splash=""
					className={cn(
						"flex w-full flex-col items-center justify-center-safe",
						// Only the splash may scroll if even the greeting, first row and
						// tip cannot fit. The foot and its popup stay outside this slot.
						// The shared scroller rule keeps `grow` instant even before
						// first scroll, without suppressing the scrollbar fade (Q3).
						bandCentred && "min-h-0 grow basis-0 overflow-y-auto",
					)}
				>
					<div
						ref={setSplash}
						className={cn(
							showSplash
								? "flex w-full shrink-0 flex-col items-center gap-6 py-4"
								: "hidden",
						)}
					>
						{/* The argument picker hides this wrapper, but dismissing it
						    must not grant the current draft another animation budget.
						    All send blocks mute motion; only setup dims the print. */}
						{showEmptyChatPrompt ? (
							<NewChatHorizon
								key={conversationId}
								quiet={noProvider || noModel || serverOffline}
								dimmed={noProvider}
								suppressed={!showSplash}
							/>
						) : null}
						{showSplash ? (
							<>
								{/*
								 * With nothing connected there is no question to ask yet: the card
								 * below says what to do, and a headline inviting a prompt the app
								 * cannot run pointed the two strongest signals on the screen in
								 * opposite directions (main's design round 1 D5; the gate arrived
								 * with this fold).
								 */}
								{noProvider ? null : (
									<h2 className="text-center text-ink text-title">
										{t("ui.chat.composer.welcome")}
									</h2>
								)}
								{!noProvider && draftTargetSlot ? (
									<div
										data-lo-composer-draft-target=""
										className="-mt-1.5 mb-2 flex w-full flex-col items-center gap-1"
									>
										{draftTargetSlot}
									</div>
								) : null}
								{noProvider ? (
									/*
									 * The connect card takes the chips' slot, not a slot of its own
									 * (main's design audit section 6): the chips are examples of what
									 * to ask, and with nothing connected there is nothing to ask yet.
									 */
									<div className={cn("w-full", CHAT_MEASURE)}>
										<ConnectProviderCard />
									</div>
								) : (
									/*
									 * The chips ABOVE the composer (§H), left-aligned on the shared
									 * measure so they share the box's left edge. Borderless ghost
									 * controls: twelve accent-washed pills was the accent budget spent
									 * four times over, and outlined ones still drew seven 3:1
									 * boundaries on examples rather than the primary action.
									 */
									<div className={cn("flex flex-col gap-3", CHAT_MEASURE)}>
										<MeasuredSuggestionStack
											band={band}
											splash={splash}
											foot={foot}
											suggestions={suggestionLabels}
											disabled={suggestionsDisabled}
											onRefusedPress={holdCaretOnRefusedPress}
											onSelect={handleSuggestionClick}
											focusComposer={() => textareaRef.current?.focus()}
										/>
										{/*
										 * The ambient tip line, under the chips. OUTSIDE
										 * `[data-lo-suggestion-stack]` deliberately: the cap reads that
										 * node's children as chips and derives rows from shared top edges
										 * (`suggestion-stack.ts`), so a non-chip child there would corrupt
										 * the row model. Inside the group, so its row lands in the cap's
										 * fixed budget automatically. The clock is suspended while the box
										 * holds a draft, so a changing peripheral line cannot pull the eye
										 * off what the user is typing.
										 */}
										<ComposerTipRow
											suspended={newMessage.trim().length > 0}
											mentionsEnabled={mentionsEnabled}
										/>
									</div>
								)}
							</>
						) : null}
					</div>
					{/* The optical counterweight belongs to free space, not the
					    group's minimum height. Its inner padding sizes a shrinkable
					    spacer: when an Ask Bar grows, this yields before any chips.
					    Keep the measured group the stable first child of the paper. */}
					{bandCentred && (
						<div
							aria-hidden="true"
							className="order-first min-h-0 overflow-clip before:block before:pt-[clamp(0px,calc((100vh-560px)*0.45),116px)]"
						/>
					)}
				</div>
				{/*
				 * THE PRE-EMPTIVE QUOTA NOTICE (design §6). One quiet line on the
				 * band, shown BEFORE the first send rather than after the refusal: an
				 * account with no credit left, or a spent plan window, is a fact the
				 * backend can state, and the user can act on it without typing first.
				 *
				 * IT SITS ABOVE THE FOOT, NOT INSIDE THE FORM (design round 1 D1,
				 * agent R1-M3, UX U6 — the converged major). Mounted below the box it
				 * pushed the bottom-anchored composer UP by the line's own height
				 * (measured: 37 px for `depleted`, 54 px for `unverified`) the moment
				 * an async read landed, and back down when the line cleared — the
				 * input moved under the pointer ~2 s after first paint on a cold
				 * load. Above the foot it is a band child beside the splash, and the
				 * splash yields its `grow` instead: the box's top edge is the same
				 * whether the line is there or not, which is the invariant this
				 * band's layout was built on (see the splash's own note). The pair
				 * that proves it — `[data-lo-composer-foot]`'s top with and without
				 * the line, on the real composer — is
				 * `scripts/quota-notice-geometry.mjs`, recorded in
				 * `docs/evidence/chat-quota-notice/README.md`.
				 *
				 * EMPTY BAND ONLY, expressed by the same `showEmptyChatPrompt` the
				 * splash and the connect line read: the notice advises a send that
				 * has not happened, so it has nothing to say once the conversation
				 * has content — and the read is disabled with the mount, which is what
				 * "enabled only on an empty session" means here.
				 *
				 * The SELECTION is the pane's own model pick, so the verdict is about
				 * the account the next send would actually use; the hook falls back
				 * to the config default only when the pane has none (its docstring
				 * carries that reasoning).
				 *
				 * `mb-2` AS WELL AS `mt-2` (design D6): the line sits above the foot,
				 * so without a bottom margin its action row is flush on the composer
				 * box's top border (measured: line bottom == foot top == 567.4, gap 0;
				 * the links' underlines touched the border in the frames). The
				 * clearance comes out of the SPLASH, not the foot — the probe in
				 * `scripts/quota-notice-geometry.mjs` re-derives both the foot's top
				 * (still 567.4) and the new gap.
				 */}
				{showEmptyChatPrompt ? (
					<div className={cn("mb-2 mt-2", CHAT_MEASURE)}>
						<QuotaNoticeLine selection={quotaNoticeSelection} />
					</div>
				) : null}
				{/*
				 * THE FOOT: the docked form. Its growth reduces the flex slot above
				 * it; the chip cap observes both, without subtracting the foot twice.
				 */}
				<div ref={setFoot} data-lo-composer-foot="" className="w-full">
					{inputContent}
				</div>
			</div>
		);
	},
);

/*
 * THE MEMO BOUNDARY (C1). This component sits under the chat pane, which
 * re-renders at stream-flush cadence, and it used to re-execute its whole
 * render on every one of those commits — once per chunk of every streaming
 * answer — even though a flush changes nothing this box reads. The boundary is
 * shallow-prop memoisation, so every prop whose identity the pane rebuilds had
 * to be frozen at its source first (`recordingProbe` in `use-credentials.ts`,
 * `canonicalStop` in `chat-content.tsx`, and `send`/`dispatchFromControl` in
 * `chat-page.tsx` via `useStableCallback`); a prop that is still rebuilt per
 * render would defeat this line, which is why those identities are part of the
 * contract rather than an optimisation. This changes WHEN the render runs,
 * never what it produces: everything the box reads reactively — its stores,
 * its own state — still re-renders it on its own schedule.
 */
export const MessageInput = memo(MessageInputForwarded);
MessageInput.displayName = "MessageInput";
