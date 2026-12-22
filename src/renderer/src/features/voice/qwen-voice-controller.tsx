/**
 * QWEN VOICE'S CONTROLLER (the backend's `docs/design/qwen-voice.md`, Q4-Q8),
 * mounted ONCE at the app root so an exchange survives navigation.
 *
 * The path of one take, end to end:
 *
 *   rig hears words -> Gateway task -> main `voice.qwen.take {taskId, text}`
 *   -> HERE: echo guard -> `/voice/utterance` (text door, the slot session)
 *   -> `voice.qwen.result {taskId, ok | code}` (the launcher speaks a Q7 phrase)
 *   -> the take's own user message on the session stream binds the turn (V14)
 *   -> its last assistant message -> `/voice/text {kind: message}`
 *   -> `voice.qwen.speak {text, kind: reply}` -> Qwen3-TTS, verbatim up to
 *      whitespace normalisation.
 *
 * An approval on the bound turn is announced the same way with `{kind: gate}`
 * and is answered ON SCREEN ONLY (V7): a spoken "yes" reaches `/utterance`,
 * which refuses it with 409 `approval_pending`.
 *
 * What it owns, and nothing else:
 *
 * 1. THE SLOT MIRROR: the feed's `voice` frame writes the store.
 * 2. THE RIG MIRROR: main's `voice.qwen.status` writes the store.
 * 3. THE SPEAK TRIGGER: one subscription to the slot session's stream, folded
 *    through `voice-turns.ts` (carried unchanged).
 * 4. THE ECHO GUARD (design "Risks"): a take that is one of the rig's own Q7
 *    phrases, or a reply or gate text this window had spoken in the last 30 s,
 *    is dropped unsent and silently - the microphone heard the rig - so the
 *    rig's own speech never steers the session or answers itself.
 *
 * THERE IS NO PATH FROM HERE TO A GATE ANSWER. This file sends `voice.utterance`
 * (words in) and `voice.text` (a source reference out), and imports nothing that
 * can approve, deny or answer. `scripts/voice-turns.test.mjs` pins that by
 * reading this folder's source.
 */

import {
	navigateOrOpenSettings,
	openSettings,
} from "@features/settings/settings-dialog-store";
import {
	desktopMedia,
	desktopResult,
	mediaError,
} from "@shared/api/local-operator/desktop-api";
import { useDesktopFeed } from "@shared/hooks/use-desktop-feed";
import { t } from "@shared/i18n";
import {
	registerVoiceSpeechLink,
	silenceSpeechForVoice,
	speechSummaryPlayed,
} from "@shared/lib/voice-speech-link";
import {
	dismissToast,
	showErrorToast,
	showInfoToast,
	showWarningToast,
} from "@shared/utils/toast-manager";
import { useQueryClient } from "@tanstack/react-query";
import { type FC, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import QWEN_PHRASES from "../../../../../resources/qwen-voice/phrases.json";
import type {
	DesktopMediaResponse,
	QwenByokMessage,
	QwenVoiceBridge,
	QwenVoiceStatus,
} from "../../../../shared/desktop-contract";
import type { DesktopVoiceText } from "../../../../shared/desktop-control-contract";
import { replayFactsOf, replayOffer } from "./spoken-summary-model";
import { applyVoiceActive, useVoiceStatus } from "./use-voice-status";
import { useVoiceSwitchSync } from "./use-voice-switch";
import { playReplyEndTone } from "./voice-earcons";
import { useVoiceOutputStore } from "./voice-output-store";
import {
	type VoiceQueueItem,
	type VoiceSpokenSource,
	activityOfEvent,
	useVoiceStore,
} from "./voice-store";
import { type VoiceStreamHandle, subscribeVoiceStream } from "./voice-stream";
import {
	VOICE_TAKE_ROW_TTL_MS,
	type VoiceSpeakSource,
	type VoiceTurnsInput,
	type VoiceTurnsState,
	initialVoiceTurns,
	stepVoiceTurns,
	takeOutstanding,
} from "./voice-turns";

/** Main's rig bridge, or undefined outside Electron (browser development). */
const bridge = (): QwenVoiceBridge | undefined =>
	(window as { api?: { desktop?: { qwenVoice?: QwenVoiceBridge } } }).api
		?.desktop?.qwenVoice;

/**
 * The utterance's idempotency key: a DASHED lowercase UUID, exactly what
 * `crypto.randomUUID()` returns, the shape the route's `RequestID` validates.
 */
export function newVoiceRequestId(): string {
	return crypto.randomUUID();
}

/* -------------------------------------------------------------------------- */
/* THE ECHO GUARD                                                              */
/* -------------------------------------------------------------------------- */

/**
 * How long a spoken text can come back through the microphone AFTER it has
 * finished playing. The launcher does not report the end of playback, so the
 * playback itself is estimated from the word count (`speechMs`) and added.
 */
export const ECHO_WINDOW_MS = 30_000;
/** Qwen3-TTS speaks at roughly 2.5 words a second. */
export const ECHO_WORDS_PER_SECOND = 2.5;

/** How long the rig takes to say `text`, estimated from its words. */
export function speechMs(text: string): number {
	return Math.ceil((echoWords(text).length / ECHO_WORDS_PER_SECOND) * 1000);
}
/** The shortest run of shared words that can make a longer take an echo. */
export const ECHO_MIN_RUN = 6;
/** The share of a take's words that run must cover. */
export const ECHO_COVERAGE = 0.8;

const NON_WORD = /[^\p{L}\p{N}\s']/gu;
const WHITESPACE = /\s+/;
/** A sentence ends at `.`, `!` or `?` followed by space or the end ("plan.txt" does not). */
const SENTENCE_END = /(?<=[.!?])\s+/u;

/*
 * Contractions spelled out, so "Voice's off" and "Voice is off" are the same
 * words. Applied after lower-casing; the apostrophe is the one punctuation mark
 * `NON_WORD` keeps so that this can run.
 */
const CONTRACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
	[/\bcan't\b/g, "can not"],
	[/\bwon't\b/g, "will not"],
	[/n't\b/g, " not"],
	[/'re\b/g, " are"],
	[/'s\b/g, " is"],
	[/'ll\b/g, " will"],
	[/'ve\b/g, " have"],
	[/'m\b/g, " am"],
	[/'d\b/g, " would"],
];

/** Lowercase words, punctuation dropped: what Parakeet and the reply share. */
export function echoWords(text: string): string[] {
	let value = text
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[\u2018\u2019]/g, "'");
	for (const [pattern, spelled] of CONTRACTIONS)
		value = value.replace(pattern, spelled);
	return value
		.replace(NON_WORD, " ")
		.replace(/'/g, "")
		.split(WHITESPACE)
		.filter(Boolean);
}

const echoKey = (text: string): string => echoWords(text).join(" ");

/* -------- the fuzzy match for SHORT takes (QA round 2, Q10) ---------------- */

/** Edit distance allowed for a one-word phrase ("Switched." heard as "Switch."). */
export const ECHO_WORD_EDITS = 2;
/** Word-level similarity a multi-word short take needs ("Voices off ..."). */
export const ECHO_WORD_SIMILARITY = 0.8;

/** Levenshtein distance between two strings (characters or word arrays). */
function editDistance<T>(
	a: ArrayLike<T>,
	b: ArrayLike<T>,
	same: (x: T, y: T) => boolean,
): number {
	let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i += 1) {
		const row = [i];
		for (let j = 1; j <= b.length; j += 1)
			row[j] = Math.min(
				previous[j] + 1,
				row[j - 1] + 1,
				previous[j - 1] + (same(a[i - 1], b[j - 1]) ? 0 : 1),
			);
		previous = row;
	}
	return previous[b.length];
}

const charDistance = (a: string, b: string): number =>
	editDistance(a, b, (x, y) => x === y);

/*
 * Two words are "the same word heard" when they are equal, or when both are
 * long enough to carry a mishearing (4+ letters) and differ by one edit:
 * "voices"/"voice", "scent"/"sent". Short words must match exactly, so "is"
 * never stands in for "it".
 */
const sameHeardWord = (a: string, b: string): boolean =>
	a === b || (a.length >= 4 && b.length >= 4 && charDistance(a, b) <= 1);

/**
 * Whether a SHORT take is the rig's `target` misheard by Parakeet. A one-word
 * target allows `ECHO_WORD_EDITS` character edits against a one-word take; a
 * longer target needs a word-level similarity of `ECHO_WORD_SIMILARITY`
 * (1 - word edits / longer length, with misheard words counted as equal).
 */
export function isHeardAs(take: string[], target: string[]): boolean {
	if (take.length === 0 || target.length === 0) return false;
	/*
	 * One word: up to `ECHO_WORD_EDITS` edits AND the same first letter. The
	 * letter is what keeps a real one-word command two edits from a phrase from
	 * being dropped ("test", "next", "best", "end" sat within two edits of the
	 * removed "Sent."), while every measured mishearing keeps the first letter
	 * ("Switch.", "switched").
	 */
	if (target.length === 1)
		return (
			take.length === 1 &&
			take[0][0] === target[0][0] &&
			charDistance(take[0], target[0]) <= ECHO_WORD_EDITS
		);
	const edits = editDistance(take, target, sameHeardWord);
	return (
		1 - edits / Math.max(take.length, target.length) >= ECHO_WORD_SIMILARITY
	);
}

/**
 * THE RIG'S OWN PHRASES (Q7), the closed set the launcher speaks from the same
 * file. A take that IS a phrase (after normalisation) is an echo at any time: a
 * person does not say "Answer it on screen first." to their own agent, and
 * relaying it is what made the rig answer itself in a loop (QA round 1, Q4).
 */
const PHRASE_WORDS: ReadonlyArray<string[]> = Object.values(
	QWEN_PHRASES as Record<string, string>,
).map(echoWords);
const PHRASE_KEYS: ReadonlySet<string> = new Set(
	PHRASE_WORDS.map((words) => words.join(" ")),
);

export function isQwenPhrase(take: string): boolean {
	const key = echoKey(take);
	return key.length > 0 && PHRASE_KEYS.has(key);
}

/**
 * A take that is a phrase as Parakeet MISHEARS it ("Scent", "Voices off for
 * this conversation.", QA round 2, Q10). Only trusted right after the rig
 * spoke a phrase (`PHRASE_ECHO_WINDOW_MS`): at any other time "sync", "set" or
 * "switch" is the user, and dropping it silently and repeatedly reads as voice
 * being broken (review round 3, M1).
 */
export function isQwenPhraseHeard(take: string): boolean {
	const words = echoWords(take);
	return PHRASE_WORDS.some((phrase) => isHeardAs(words, phrase));
}

/**
 * How long after the launcher speaks a phrase its mishearing can come back:
 * a phrase is at most 6 words (~2.5 s of speech), then Parakeet's end of turn.
 */
export const PHRASE_ECHO_WINDOW_MS = 10_000;

/*
 * When the launcher last spoke a phrase, as far as this window can tell: it
 * speaks one for a refusal that is not an echo, cancel or close (relay-core
 * `phraseForOutcome`), and "Switched." on a slot change between two sessions.
 * A successful take speaks nothing.
 */
let phraseSpokenAt: number | null = null;

export function markPhraseSpoken(now = Date.now()): void {
	phraseSpokenAt = now;
}

function phraseJustSpoken(now: number): boolean {
	return (
		phraseSpokenAt !== null &&
		now >= phraseSpokenAt &&
		now - phraseSpokenAt <= PHRASE_ECHO_WINDOW_MS
	);
}

/**
 * s2s's `--max_speech_ms` cap. It is a SAFETY NET, not a normal bound (review
 * BRIEF-1): segments soft-end through smart-turn at ~10.6 s, and QA's 60 s take
 * produced no discard at all. A segment that DOES reach the cap is thrown away
 * whole by the VAD with no take and no error, so the app owes the person a line
 * instead of silence. Rare, therefore cheap.
 */
export const LONG_TAKE_MS = 30_000;

/** The line the strip owes after a dropped take, as its catalogue key. */
export function takeDroppedNotice(): string {
	return t("ui.chat.voice.take_too_long");
}

/**
 * The drop guard's segment clock. Owned by the component instance (a ref), not
 * the module: a remount is a new listener, and it must not inherit a segment
 * the mount before it opened (review round 2, nit 1).
 */
export type SpeechSegmentClock = { startedAt: number | null };

/**
 * Fold one speech event into the drop guard, on the Gateway's clock.
 *
 * WHY DURATION AND NOT "NO TAKE ARRIVED": a take reaches this window seconds
 * after the segment ends (STT runs first), so "no take yet" cannot be told apart
 * from "take still transcribing". A segment at the cap is exactly what the VAD
 * throws away when it does throw one away, so its length is the only local
 * evidence. Returns the time of the drop, or null when this event says nothing.
 */
export function noteSpeechSegment(
	clock: SpeechSegmentClock,
	type: string,
	at: number,
): number | null {
	if (type === "realtime.provider.speech_started") {
		clock.startedAt = at;
		return null;
	}
	if (type !== "realtime.provider.speech_stopped") return null;
	const started = clock.startedAt;
	clock.startedAt = null;
	if (started === null) return null;
	return at - started >= LONG_TAKE_MS ? at : null;
}

/** The longest run of consecutive words `a` and `b` share. */
function longestSharedRun(a: string[], b: string[]): number {
	let best = 0;
	let previous = new Array<number>(b.length + 1).fill(0);
	for (let i = 1; i <= a.length; i += 1) {
		const row = new Array<number>(b.length + 1).fill(0);
		for (let j = 1; j <= b.length; j += 1) {
			if (a[i - 1] !== b[j - 1]) continue;
			row[j] = previous[j - 1] + 1;
			if (row[j] > best) best = row[j];
		}
		previous = row;
	}
	return best;
}

/**
 * Whether `take` is an echo of `spoken`, the rule round 1 settled on: the take
 * must BE the spoken text, not merely share its vocabulary.
 *
 * - A take of `ECHO_MIN_RUN` (6) words or more is an echo when one CONTIGUOUS
 *   run of words it shares with the spoken text is at least 6 words long and
 *   covers at least 80% of the take. Contiguous, not a subsequence: the earlier
 *   in-order-subsequence ratio dropped real follow-ups such as "can you mock the
 *   clock" after a reply that happened to contain "mock the clock".
 * - A shorter take is an echo only when it equals the whole spoken text, or one
 *   of its sentences under 6 words. Too few words to tell otherwise, and
 *   dropping a real "stop" is worse than relaying a stray fragment.
 */
export function isEcho(take: string, spoken: string): boolean {
	const a = echoWords(take);
	const b = echoWords(spoken);
	if (a.length === 0 || b.length === 0) return false;
	if (a.length < ECHO_MIN_RUN) {
		/*
		 * EXACT, not fuzzy (review round 3, m1): a reply sentence is open text,
		 * so a near match is as likely the user answering it - "should I fix the
		 * parser" after "Should I fix the loader?", "fix" after "Fixed." - as
		 * its echo. Only the whole text, or one whole short sentence of it.
		 */
		const key = a.join(" ");
		if (key === b.join(" ")) return true;
		return spoken
			.split(SENTENCE_END)
			.map(echoWords)
			.some((part) => part.length < ECHO_MIN_RUN && part.join(" ") === key);
	}
	const run = longestSharedRun(a, b);
	return run >= ECHO_MIN_RUN && run / a.length >= ECHO_COVERAGE;
}

/** What this window asked the rig to say, newest last, for the guard. */
const recentlySpoken: { text: string; at: number }[] = [];

export function rememberSpoken(text: string, now = Date.now()): void {
	recentlySpoken.push({ text, at: now });
	while (recentlySpoken.length > 16) recentlySpoken.shift();
}

/**
 * The echo guard's verdict for one take: a Q7 phrase at any time; a misheard
 * phrase within `PHRASE_ECHO_WINDOW_MS` of the rig speaking one; or a reply or
 * gate text this window had the rig say, within its estimated playback plus
 * 30 s (review round 2, minor 2: a long reply still plays after 30 s).
 */
export function takeIsEcho(text: string, now = Date.now()): boolean {
	if (isQwenPhrase(text)) return true;
	if (phraseJustSpoken(now) && isQwenPhraseHeard(text)) return true;
	return recentlySpoken.some(
		(entry) =>
			now - entry.at <= ECHO_WINDOW_MS + speechMs(entry.text) &&
			isEcho(text, entry.text),
	);
}

/* -------------------------------------------------------------------------- */
/* THE TAKE PATH                                                               */
/* -------------------------------------------------------------------------- */

/** One take's outcome, as `voice.qwen.result` and the driver verb report it. */
export type VoiceTakeOutcome =
	| { ok: true; status: number; sessionId: string; requestId: string }
	| {
			ok: false;
			status: number;
			code: string;
			sessionId: string | null;
			detail?: string;
	  };

/**
 * Localized sentence for a fail-closed Voice Lock setup/auth/provider refusal,
 * or null for non-Voice-Lock codes (including silent drop codes handled above).
 */
export function voiceLockRefusalMessage(
	code: string | undefined,
): string | null {
	switch (code) {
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
			return t("ui.common.speech.voice_lock.error_unsupported_provider");
		default:
			return null;
	}
}

function showVoiceLockRefusalToast(code: string, message: string): void {
	showWarningToast(message, {
		id: `voice-lock-refusal:${code}`, // i18n: ignore toast deduplication id, never rendered
		action: {
			label: t("ui.common.speech.voice_lock.open_settings"),
			onClick: () => openSettings({ panel: "voice" }),
		},
	});
}

/** The sentence a refused take owes the reader, per voice code. */
function utteranceFailure(result: DesktopMediaResponse): string {
	if (result.kind === "error" && result.voiceCode === "voice_not_enabled")
		return t("ui.chat.voice.not_enabled");
	if (result.kind === "error" && result.voiceCode === "approval_pending")
		return t("ui.chat.voice.card_pending");
	if (result.kind === "error" && result.voiceCode === "empty_transcript")
		return t("ui.chat.voice.empty_transcript");
	if (result.kind === "error" && result.voiceCode === "voice_lock_filtered")
		return t("ui.common.speech.voice_lock.no_target_speech");
	if (
		result.kind === "error" &&
		result.voiceCode === "voice_lock_insufficient_audio"
	)
		return t("ui.common.speech.voice_lock.insufficient_audio");
	if (result.kind === "error") {
		const voiceLock = voiceLockRefusalMessage(result.voiceCode);
		if (voiceLock !== null) return voiceLock;
	}
	return t("ui.chat.voice.utterance_failed", {
		reason: mediaError(result).message,
	});
}

/**
 * Send one take's words to the session holding the slot and arm the speak
 * trigger. The ONE take path: the rig's `voice.qwen.take` and the dev driver's
 * `voiceTake(text)` both come through here, so there is no second thing to
 * review.
 */
export async function sendVoiceTake(text: string): Promise<VoiceTakeOutcome> {
	const sessionId = useVoiceStore.getState().active?.session_id ?? null;
	/*
	 * THE ECHO GUARD RUNS FIRST, before the slot and card checks, because each of
	 * those answers with a phrase the rig speaks aloud: an echoed "Answer it on
	 * screen first." refused at the card, or "Voice is off for this
	 * conversation." refused for an empty slot, would be spoken again and heard
	 * again, forever (QA round 1, Q4). `echo` is a SILENT drop: the launcher says
	 * nothing for it, and nothing is sent.
	 */
	if (takeIsEcho(text)) {
		console.warn("[voice] take dropped by the echo guard");
		return { ok: false, status: 0, code: "echo", sessionId };
	}
	if (!sessionId)
		return { ok: false, status: 0, code: "voice_not_enabled", sessionId };
	/*
	 * PAUSED ADMITS NO TAKES. The page that would hear one is closed, so a take
	 * arriving here is a stale one - and admitting it would put "Working" up for
	 * words nobody heard. Silent, like the echo guard: there is nothing to say.
	 */
	if (useVoiceStore.getState().rig?.paused)
		return { ok: false, status: 0, code: "paused", sessionId };
	if (!text.trim())
		return { ok: false, status: 0, code: "empty_transcript", sessionId };
	/*
	 * A CARD ON SCREEN REFUSES WORDS (V13): the route would answer 409
	 * `approval_pending`, so the take is not sent at all - an approval or a
	 * blocking ask is answered on screen, and words must not withdraw it. The same
	 * code goes back to the launcher, which speaks its `on_screen_first` phrase.
	 */
	if (voiceCardPending(sessionId)) {
		showCardToast(sessionId, t("ui.chat.voice.card_pending"));
		useVoiceStore.getState().noteNotSent(sessionId, text, Date.now());
		return { ok: false, status: 409, code: "approval_pending", sessionId };
	}
	/*
	 * The id is minted BEFORE arming, because it is the binding: the server mints
	 * the take's user message with `message.id == request_id`, and only the turn
	 * whose stream carries that message answers this take (V14). Armed at send,
	 * not at the answer: a fast turn can beat the 200 home.
	 */
	const requestId = newVoiceRequestId();
	feedTurns(sessionId, { kind: "armed", requestId });
	scheduleTakeExpiry(sessionId, requestId);
	useVoiceStore.getState().setExchange("working", sessionId);
	/* The strip's subject and the history's `You:` half, from the same call. */
	useVoiceStore.getState().noteTake(sessionId, text, Date.now());
	let result: DesktopMediaResponse;
	try {
		result = await desktopMedia(
			{
				op: "voice.utterance",
				sessionId,
				requestId,
				text,
				textOrigin: "qwen_s2s",
			},
			null,
		);
	} catch (error) {
		// A thrown send is a failed send: nothing was admitted.
		feedTurns(sessionId, { kind: "disarmed", requestId });
		const reason = error instanceof Error ? error.message : String(error);
		useVoiceStore.getState().setExchange("error", sessionId, "not_sent");
		showErrorToast(t("ui.chat.voice.utterance_failed", { reason }));
		return { ok: false, status: 0, code: "failed", sessionId, detail: reason };
	}
	if (result.kind === "json" && result.status >= 200 && result.status < 300) {
		// `working` only while the session still owes an answer: a fast turn can
		// already have been spoken by the time this 200 lands.
		settleExchange(sessionId);
		return { ok: true, status: result.status, sessionId, requestId };
	}
	feedTurns(sessionId, { kind: "disarmed", requestId });
	const code =
		result.kind === "error" ? (result.voiceCode ?? "failed") : "failed";
	const sentence = utteranceFailure(result);
	const voiceLockMessage = voiceLockRefusalMessage(code);
	if (code === "approval_pending") {
		// The card is on screen and blocking; the take changed nothing (V7, V13).
		settleExchange(sessionId);
		showCardToast(sessionId, sentence);
	} else if (
		code === "voice_lock_filtered" ||
		code === "voice_lock_insufficient_audio"
	) {
		// Bystander speech or sub-threshold blip dropped silently by Voice Lock —
		// settle cleanly with zero toast and keep listening.
		settleExchange(sessionId);
	} else if (voiceLockMessage !== null) {
		// Fail-closed Voice Lock setup/auth/availability refusal: show actionable
		// localized notice with a 1-click jump to Settings › Speech.
		useVoiceStore.getState().setExchange("error", sessionId, "not_sent");
		showVoiceLockRefusalToast(code, voiceLockMessage);
	} else if (code === "empty_transcript") {
		settleExchange(sessionId);
		showInfoToast(sentence);
	} else {
		useVoiceStore.getState().setExchange("error", sessionId, "not_sent");
		showErrorToast(sentence);
	}
	return {
		ok: false,
		status: result.status,
		code,
		sessionId,
		detail: result.kind === "error" ? result.detail : "",
	};
}

/**
 * BRING-YOUR-OWN-KEY TAKES. Main hears the person and uploads the recording
 * itself, so this window is TOLD about a take rather than sending it, and the
 * rest is the rig path's own: the binding is armed BEFORE the upload (the
 * server mints the take's user message with `message.id == request_id`, and a
 * fast turn can beat the 200 home), the take's own turn answers it, and its last
 * assistant message is spoken through the same `voice.text` -> `speak` door.
 *
 * Only the slot holder's takes count: a message for a session that no longer
 * holds the slot changes nothing here (the upload already happened; the server
 * decided what it was).
 */
/** The provider's sentence when main passed one on, else null: none is invented here. */
function providerWords(detail: unknown): string | null {
	return typeof detail === "string" && detail.trim() ? detail : null;
}

export function applyByokMessage(message: unknown): void {
	const value = message as Partial<QwenByokMessage> | null;
	if (!value || typeof value !== "object") return;
	const sessionId = (value as { sessionId?: unknown }).sessionId;
	if (typeof sessionId !== "string") return;
	if (useVoiceStore.getState().active?.session_id !== sessionId) return;
	const store = useVoiceStore.getState();
	if (value.kind === "speech_failed") {
		// The reply is on screen either way; this only says it was not spoken. A
		// provider's own sentence (credit too low, signed out, no key, none chosen)
		// is shown as written; otherwise the app's short line.
		showWarningToast(
			providerWords(value.detail) ??
				t(
					value.code === "voice_rate_limited"
						? "ui.chat.voice.byok_speech_rate_limited"
						: "ui.chat.voice.byok_speech_failed",
				),
		);
		/*
		 * A SPEAK THAT FAILED BEFORE IT STARTED SENDS NO PLAYBACK EVENT: BYOK's
		 * `failReply` emits `speech_failed` alone before segment 0, and
		 * `cancelReply` emits `cancelled` only once something started. A runner
		 * waiting on `playback.started` falls through to the next waiting message.
		 */
		if (runner === "starting") {
			setRunner("idle");
			void advanceQueue();
		}
		return;
	}
	if (value.kind === "segment_start") {
		const index = (value as { index?: unknown }).index;
		if (typeof index === "number" && Number.isInteger(index))
			store.setReadingIndex(sessionId, index);
		return;
	}
	const requestId = (value as { requestId?: unknown }).requestId;
	if (typeof requestId !== "string") return;
	if (value.kind === "take_start") {
		feedTurns(sessionId, { kind: "armed", requestId });
		scheduleTakeExpiry(sessionId, requestId);
		store.setExchange("working", sessionId);
		return;
	}
	if (value.kind === "take_done") {
		// The words the SERVER heard: the strip's subject and the history's `You:`.
		if (typeof value.text === "string")
			store.noteTake(sessionId, value.text, Date.now());
		settleExchange(sessionId);
		return;
	}
	if (value.kind !== "take_failed") return;
	feedTurns(sessionId, { kind: "disarmed", requestId });
	/*
	 * A PROVIDER'S OWN SENTENCE WINS for the refusals that carry one (the codes
	 * below and a 402): "Your Radient credit balance is too low...", "Not signed in
	 * to Radient.", "No ElevenLabs API key is stored.". The take was not sent, so
	 * the strip says so as it does for every other refused take.
	 */
	const words = providerWords(value.detail);
	if (
		words !== null &&
		(value.status === 402 ||
			value.code === "stt_unavailable" ||
			value.code === "voice_unavailable" ||
			value.code === "voice_provider_unset")
	) {
		store.setExchange("error", sessionId, "not_sent");
		showErrorToast(words);
		return;
	}
	const voiceLockMessage = voiceLockRefusalMessage(value.code);
	if (voiceLockMessage !== null) {
		store.setExchange("error", sessionId, "not_sent");
		showVoiceLockRefusalToast(value.code ?? "voice_lock", voiceLockMessage);
		return;
	}
	switch (value.code) {
		case "approval_pending":
			// The card is on screen and blocking; the take changed nothing (V7, V13).
			settleExchange(sessionId);
			showCardToast(sessionId, t("ui.chat.voice.card_pending"));
			return;
		case "voice_lock_filtered":
		case "voice_lock_insufficient_audio":
			// Bystander speech or sub-threshold blip dropped silently by Voice Lock —
			// keep Voice Mode listening cleanly with zero toast.
			settleExchange(sessionId);
			return;
		case "empty_transcript":
			settleExchange(sessionId);
			showInfoToast(t("ui.chat.voice.empty_transcript"));
			return;
		case "voice_rate_limited":
			store.setExchange("error", sessionId, "not_sent");
			showErrorToast(t("ui.chat.voice.byok_rate_limited"));
			return;
		case "stt_unavailable":
		case "voice_unavailable":
			store.setExchange("error", sessionId, "not_sent");
			showErrorToast(t("ui.chat.voice.byok_stt_failed"));
			return;
		case "voice_provider_unset":
			store.setExchange("error", sessionId, "not_sent");
			showErrorToast(t("ui.chat.voice.provider_unset"));
			return;
		case "voice_not_enabled":
			store.setExchange("error", sessionId, "not_sent");
			showErrorToast(t("ui.chat.voice.not_enabled"));
			return;
		default:
			store.setExchange("error", sessionId, "not_sent");
			showErrorToast(t("ui.chat.voice.error_not_sent"));
	}
}

/** One rig take: the take path, then its admission back to the launcher. */
async function onRigTake(take: { taskId: string; text: string }) {
	const outcome = await sendVoiceTake(take.text);
	/*
	 * A SUCCESS IS SILENT (plan §7), and so are an echo, a cancel and a close;
	 * every other refusal is answered with a phrase, and only then can that
	 * phrase be heard back. Marking a success as "a phrase was spoken" held the
	 * one-word echo rule over the next ten seconds of real speech.
	 */
	const spoken =
		!outcome.ok &&
		![
			"echo",
			"cancelled",
			"closed",
			"paused",
			"voice_lock_filtered",
			"voice_lock_insufficient_audio",
		].includes(outcome.code);
	if (spoken) markPhraseSpoken();
	await bridge()?.result(
		outcome.ok
			? { taskId: take.taskId, ok: true }
			: { taskId: take.taskId, ok: false, code: outcome.code },
	);
}

/* -------------------------------------------------------------------------- */
/* THE TURN FOLD (per session, module state)                                   */
/* -------------------------------------------------------------------------- */

/*
 * KEPT ACROSS A SLOT ROUND-TRIP: A -> B -> A must not re-announce the gate A
 * already announced, nor re-speak a message A already spoke, so a session's
 * dedupe sets outlive the slot leaving it. What does NOT outlive it is the
 * in-flight part (`resetTurnFlight`). Bounded; the oldest session goes.
 */
const TURN_SESSIONS_KEPT = 8;
const turnsBySession = new Map<string, VoiceTurnsState>();
let speakSink: ((source: VoiceSpeakSource) => void) | null = null;

/**
 * "Keep reading while I talk", read at the moment of each decision so the switch
 * applies to the next sentence with no restart. Off by default.
 */
function keepReadingOn(): boolean {
	return useVoiceOutputStore.getState().keepReading === true;
}

export function feedTurns(sessionId: string, input: VoiceTurnsInput): void {
	const before = turnsBySession.get(sessionId) ?? initialVoiceTurns();
	const step = stepVoiceTurns(before, input, {
		keepReading: keepReadingOn(),
	});
	clearTakeExpiry(before, step.state);
	turnsBySession.delete(sessionId);
	turnsBySession.set(sessionId, step.state);
	while (turnsBySession.size > TURN_SESSIONS_KEPT) {
		const oldest = turnsBySession.keys().next().value;
		if (oldest === undefined) break;
		turnsBySession.delete(oldest);
	}
	useVoiceStore
		.getState()
		.setCardPending(sessionId, step.state.pendingCard !== null);
	// A take consumed (answered, interrupted, expired) settles the header.
	if (takeOutstanding(before) && !takeOutstanding(step.state))
		settleExchange(sessionId);
	if (step.clear) clearReadAloud();
	for (const source of step.speak) speakSink?.(source);
}

/**
 * THE ANSWERING WINDOW CLOSED (a typed message or a new take): the waiting
 * read-aloud queue is dropped and its messages read "Not played". The one
 * already playing finishes - the person took the turn back, not the audio.
 */
function clearReadAloud(): void {
	useVoiceStore.getState().clearQueue();
}

/* -------------------------------------------------------------------------- */
/* THE READ-ALOUD RUNNER                                                       */
/* -------------------------------------------------------------------------- */

/** idle -> starting (speak issued) -> playing (`playback.started`) -> idle. */
let runner: "idle" | "starting" | "playing" = "idle";
let runnerEpoch = 0;
let runnerTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * The automatic item whose speak is out (from `shiftQueue` until the ask
 * settles), so a Replay press that takes the epoch over can mark it "Not
 * played": its ask is stale from that moment and nothing else would record it.
 */
let automaticInFlight: VoiceQueueItem | null = null;

/**
 * How long past the word estimate a lost `playback.ended` is waited for before
 * the runner moves on. `speechMs` is the repo's own estimator (2.5 words/s), and
 * the multiplier plus floor is generous because a stalled queue is worse than a
 * late advance; the next speak replaces the audio anyway (BYOK stops first).
 */
const RUNNER_LOST_GRACE_MS = 15_000;
const RUNNER_ESTIMATE_FACTOR = 2;

function clearRunnerTimer(): void {
	if (runnerTimer !== null) clearTimeout(runnerTimer);
	runnerTimer = null;
}

/**
 * EACH WAIT IS BOUNDED: `starting` waits the playback-start window (a speak the
 * rig accepted and then never reported - BYOK's `failReply` before segment 0
 * sends `speech_failed` alone, and `cancelReply` is silent when nothing started -
 * would otherwise hold the queue for good), and `playing` waits past the word
 * estimate for a lost `playback.ended`. The timeout falls through to the next
 * waiting message.
 */
function setRunner(next: "idle" | "starting" | "playing"): void {
	runner = next;
	clearRunnerTimer();
	if (next === "idle") return;
	const delay =
		next === "starting"
			? PLAYBACK_START_WINDOW_MS
			: Math.max(
					30_000,
					speechMs(useVoiceStore.getState().lastSpoken?.text ?? "") *
						RUNNER_ESTIMATE_FACTOR +
						RUNNER_LOST_GRACE_MS,
				);
	const timer = setTimeout(() => {
		runnerTimer = null;
		if (runner !== next) return;
		runner = "idle";
		void advanceQueue();
	}, delay);
	(timer as { unref?: () => void }).unref?.();
	runnerTimer = timer;
}

/** Start the next waiting message if the runner and the queue are free. */
async function advanceQueue(): Promise<void> {
	if (runner !== "idle") return;
	const state = useVoiceStore.getState();
	const holder = state.active?.session_id;
	if (!holder) return;
	const item = state.shiftQueue();
	if (!item) return;
	if (item.sessionId !== holder) return;
	// Played through the card's own Play while it waited: skip it, keep the run.
	if (speechSummaryPlayed(item.messageId)) {
		state.markSkipped(item);
		void advanceQueue();
		return;
	}
	const epoch = ++runnerEpoch;
	automaticInFlight = item;
	setRunner("starting");
	let accepted = false;
	try {
		accepted = await speakSource(
			holder,
			{ kind: "message", messageId: item.messageId },
			{ epoch },
		);
	} finally {
		if (automaticInFlight === item) automaticInFlight = null;
	}
	// A Replay press or a clear took over while the ask was out.
	if (epoch !== runnerEpoch) return;
	if (accepted) {
		// A muted rig plays nothing observable: the queue moves on at once.
		if (useVoiceStore.getState().rig?.muted === true) {
			setRunner("idle");
			void advanceQueue();
		}
		return;
	}
	// Refused, or nothing to say: drop it and try the next waiting message.
	setRunner("idle");
	void advanceQueue();
}

/** One message read aloud automatically: queue it and start the runner. */
async function readAloud(sessionId: string, messageId: string): Promise<void> {
	const state = useVoiceStore.getState();
	if (state.active?.session_id !== sessionId) return;
	// READ ONCE (design D6): a summary the card's own Play already read, or is
	// reading, is not spoken again by the voice lane.
	if (speechSummaryPlayed(messageId)) return;
	// Muted keeps today's path: the entry is written muted ("Not spoken (muted)").
	if (state.rig?.muted === true) {
		await speakSource(sessionId, { kind: "message", messageId }, {});
		return;
	}
	state.enqueue({ sessionId, messageId });
	void advanceQueue();
}

/** Stop the runner's claim without touching the audio (talk, pause, mute, move). */
function stopRunner(): void {
	runnerEpoch++;
	setRunner("idle");
}

/** `working` while the session still owes this window an answer, else rest. */
function settleExchange(sessionId: string): void {
	const voice = useVoiceStore.getState();
	if (voice.exchange && voice.exchange.sessionId !== sessionId) return;
	const owed = takeOutstanding(
		turnsBySession.get(sessionId) ?? initialVoiceTurns(),
	);
	voice.setExchange(owed ? "working" : null, sessionId);
}

const takeExpiry = new Map<string, ReturnType<typeof setTimeout>>();

/** Drop a take whose user row never arrived, after `VOICE_TAKE_ROW_TTL_MS`. */
function scheduleTakeExpiry(sessionId: string, requestId: string): void {
	const timer = setTimeout(() => {
		takeExpiry.delete(requestId);
		feedTurns(sessionId, { kind: "expired", requestId });
		if (turnsBySession.get(sessionId)?.takes.includes(requestId))
			scheduleTakeExpiry(sessionId, requestId);
	}, VOICE_TAKE_ROW_TTL_MS);
	(timer as { unref?: () => void }).unref?.();
	takeExpiry.set(requestId, timer);
}

function clearTakeExpiry(before: VoiceTurnsState, after: VoiceTurnsState) {
	for (const id of before.takes) {
		if (after.takes.includes(id)) continue;
		const timer = takeExpiry.get(id);
		if (timer === undefined) continue;
		clearTimeout(timer);
		takeExpiry.delete(id);
	}
}

/** The slot left this session: forget its takes, keep what it has said. */
function resetTurnFlight(sessionId: string): void {
	const state = turnsBySession.get(sessionId);
	if (!state) return;
	clearTakeExpiry(state, initialVoiceTurns());
	turnsBySession.set(sessionId, {
		...initialVoiceTurns(),
		spoken: state.spoken,
		announced: state.announced,
	});
	useVoiceStore.getState().setCardPending(sessionId, false);
}

/** Whether the slot session has a card pending, as its stream last said. */
export function voiceCardPending(sessionId: string): boolean {
	return Boolean(turnsBySession.get(sessionId)?.pendingCard);
}

/*
 * ONE TOAST PER SESSION FOR "A CARD IS ON SCREEN": the gate's announcement and
 * a refused take say the same thing, so they share an id and the later replaces
 * the earlier.
 */
export const voiceCardToastId = (sessionId: string): string =>
	`voice-card:${sessionId}`;

/* -------------------------------------------------------------------------- */
/* WHAT A GATEWAY EVENT MAY DO HERE                                            */
/* -------------------------------------------------------------------------- */

/**
 * How long after this window asks the rig to speak a `playback.started` may
 * still count as that request's own start. The audio begins well inside this on
 * every measured run; the bound exists so a `lastSpoken` left over from an
 * earlier reply cannot re-arm "Speaking" minutes later.
 */
const PLAYBACK_START_WINDOW_MS = 30_000;

type VoiceEventState = Pick<
	ReturnType<typeof useVoiceStore.getState>,
	"active" | "exchange" | "playbackStartedAt" | "lastSpoken" | "activity"
>;

/**
 * THE GATEWAY'S PLAYBACK EVENTS ARE GLOBAL; THIS WINDOW'S ARE NOT (QA round 4's
 * note). The events name no session, and after a move the old conversation's
 * tail still arrives. `setActive` clears the exchange and the playback clock at
 * the move, so the tail that arrives afterwards had no reason to be speaking
 * here — yet the handler used to set the activity for every event and play the
 * end cue for every accepted `ended`, which put "Speaking" then "Reply ended"
 * on a conversation that never played anything.
 *
 * The rule is derived from what must be true for a playback to exist HERE:
 *   - the slot is held by this window (an event with no slot is about nothing);
 *   - `started` needs a reason to be speaking now: an owed exchange (a take this
 *     window relayed), an already-open playback (a repeated start frame), or a
 *     speak this window issued for THIS session just before. Typed replies and
 *     gate announcements come through that same `speakSource` door, so
 *     `lastSpoken` is the record of both;
 *   - `ended` / `cancelled` need the playback clock open — the start this window
 *     admitted. Without it they are the old session's tail: no phase, no tick,
 *     no cue.
 * Speech events are not playback events and are deliberately not gated: they
 * come from our own microphone and fire legitimately right after a resume.
 * `realtime.response.done` drives no phase (`activityOfEvent` answers null), so
 * there is nothing there to gate.
 */
export function voiceEventEffects(
	state: VoiceEventState,
	type: string,
	accepted: boolean | undefined,
	now: number,
	keepReading = false,
): {
	/** The activity to mirror; `undefined` leaves it alone. */
	activity: "speaking" | "hearing" | null | undefined;
	/**
	 * Whether this event is the person talking over the read-aloud and so cuts it
	 * (stops the runner, drops the waiting queue, closes the window). Never with
	 * "Keep reading while I talk" on: they overlap, nothing is cut.
	 */
	yields: boolean;
	/** The playback note to record, if this window may record it. */
	playback: "started" | "ended" | "cancelled" | null;
	/** Whether the reply-end cue may play. */
	tone: boolean;
} {
	const playbackEvent = type.startsWith("realtime.playback.");
	const holder = state.active?.session_id;
	const spoken = state.lastSpoken;
	const ours =
		!playbackEvent ||
		(Boolean(holder) &&
			(type === "realtime.playback.started"
				? state.playbackStartedAt !== null ||
					state.exchange?.kind === "working" ||
					(spoken !== null &&
						spoken.sessionId === holder &&
						now - spoken.at < PLAYBACK_START_WINDOW_MS)
				: state.playbackStartedAt !== null));
	const next = activityOfEvent(type);
	/*
	 * KEEP READING: the strip says what is MOST audible. While a reply is being
	 * read, the person's speech neither repaints it as "Hearing you" nor, when
	 * it ends, idles it - the reply's own `playback.ended` does that.
	 */
	const overlapped =
		keepReading &&
		state.activity === "speaking" &&
		type.startsWith("realtime.provider.speech_");
	const activity =
		next === null || !ours || overlapped
			? undefined
			: next === "idle"
				? null
				: next;
	let playback: "started" | "ended" | "cancelled" | null = null;
	if (ours && holder) {
		if (type === "realtime.playback.started") playback = "started";
		else if (type === "realtime.playback.ended" && accepted === true)
			playback = "ended";
		else if (type === "realtime.playback.cancelled") playback = "cancelled";
	}
	return {
		activity,
		yields: activity === "hearing" && !keepReading,
		playback,
		tone: playback === "ended",
	};
}

/** The router's navigate, set by the mounted controller (it sits inside the router). */
let openSession: ((sessionId: string) => void) | null = null;
/** The same router, for a route that is not a conversation (Settings). */
let openRoute: ((route: string) => void) | null = null;

/**
 * Install the route opener; returns its remover. The controller installs the
 * router's navigate while it is mounted; a test installs a recorder.
 */
export function registerVoiceRouteOpener(
	open: (route: string) => void,
): () => void {
	openRoute = open;
	return () => {
		if (openRoute === open) openRoute = null;
	};
}

/** The strip's "Choose provider": the Speech section, where the choice is made. */
export function openSpeechSettings(): void {
	openRoute?.("/settings?section=speech");
}

/** The strip's "Set up in Providers": that provider's own page. */
export function openProviderSetup(provider: string | null | undefined): void {
	openRoute?.(
		provider
			? `/settings?section=providers&provider=${encodeURIComponent(provider)}`
			: "/settings?section=providers",
	);
}

/**
 * Go to the conversation that holds the slot, for the composer's "Go there".
 * The chat page installs the navigator while its controller is mounted (see
 * `QwenVoiceController`), so this is the same door the card toast's "Open" uses.
 */
export function openVoiceSession(sessionId: string): void {
	openSession?.(sessionId);
}

/** The session the window shows now, from the `HashRouter` URL. */
const VIEWED_CHAT = /^#\/chat\/([^/?#]+)/;
export function viewedSessionId(
	hash = globalThis.location?.hash ?? "",
): string | null {
	const match = VIEWED_CHAT.exec(hash);
	return match ? decodeURIComponent(match[1]) : null;
}

/*
 * ONLY WHEN BEN IS ELSEWHERE (round 1, U5/D7): inside the voice session the
 * header's own hint says "Answer on screen first." beside the card itself, so
 * a toast there repeats it. Elsewhere the toast is how he learns of the card,
 * and its "Open" action takes him to it.
 */
function showCardToast(sessionId: string, message: string): void {
	if (viewedSessionId() === sessionId) return;
	showWarningToast(message, {
		id: voiceCardToastId(sessionId),
		action: {
			label: t("ui.chat.voice.open_session"),
			onClick: () => openSession?.(sessionId),
		},
	});
}

/* -------------------------------------------------------------------------- */
/* SPEAKING                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Whether the server cut the spoken text at its cap (plan §8). An absent field
 * is "not cut": the backend slice that adds `truncated` lands in parallel, so a
 * reply without it is the normal case, not an error.
 */
export function spokenTruncated(
	spoken: DesktopVoiceText | null | undefined,
): boolean {
	return spoken?.truncated === true;
}

/**
 * What the server spoke for a message: its `spoken_source`, with a missing field
 * (a server from before the summary) reading as `reply` - the whole reply cleaned
 * and capped, which is what every older server does.
 */
export function spokenSourceOf(
	spoken: DesktopVoiceText | null | undefined,
): VoiceSpokenSource {
	return spoken?.spoken_source === "summary" ? "summary" : "reply";
}

/**
 * Speak one source reference: the server resolves the words (`/voice/text`),
 * main checks they are the words it just relayed, and the rig says them. The
 * renderer never composes what is spoken.
 *
 * `replay` is the ONE way a message is spoken twice. The turn fold's dedupe
 * (`voice-turns.ts`, a message id spoken once across reconnect replays) guards
 * the AUTOMATIC path - a replayed stream frame must not read a reply out again -
 * and lives in `stepVoiceTurns`, upstream of this function; a person pressing
 * Replay is an explicit new take and calls here directly, so no dedupe set is
 * written, read or bypassed.
 */
async function speakSource(
	sessionId: string,
	source: VoiceSpeakSource,
	options: { replay?: boolean; epoch?: number } = {},
): Promise<boolean> {
	// Whether the rig accepted the words (the queue runner advances on a refusal).
	if (source.kind === "gate") {
		/*
		 * A GATE ANNOUNCEMENT OUTRANKS THE READ-ALOUD QUEUE: stop the runner and
		 * drop the waiting summaries ("Not played"). Otherwise the cancel of the
		 * item now playing would advance the queue over the announcement and cut
		 * its words (review round 1, MAJOR).
		 */
		stopRunner();
		useVoiceStore.getState().clearQueue();
		// The announcement's on-screen half: the approval card is the only answer.
		showCardToast(sessionId, t("ui.chat.voice.approval_waiting"));
	}
	/*
	 * THE REQUEST IS OPEN FROM HERE, so the message's block says "Speaking" and its
	 * Replay waits, instead of claiming "Spoken aloud" from the record written
	 * below. Every way out of this function that is not the rig's own playback
	 * closes it.
	 */
	const request =
		source.kind === "message"
			? { sessionId, messageId: source.messageId, at: Date.now() }
			: null;
	const closeRequest = () => {
		const current = useVoiceStore.getState().speakRequest;
		if (
			request &&
			current?.at === request.at &&
			current.sessionId === sessionId
		)
			useVoiceStore.getState().setSpeakRequest(null);
	};
	useVoiceStore.getState().setSpeakRequest(request);
	// A Replay of a card that was highlighted: its old position must not draw
	// over the new request while `voice.text` is out.
	const readingAtOpen = useVoiceStore.getState().reading;
	const clearedReading =
		request !== null && readingAtOpen?.messageId === request.messageId;
	if (clearedReading) useVoiceStore.getState().setReading(null);
	// When the ask comes to nothing the card may still be playing (a Replay press
	// is a barge-in that can be refused), so what it took away goes back.
	const putReadingBack = () => {
		if (clearedReading && useVoiceStore.getState().reading === null)
			useVoiceStore.getState().setReading(readingAtOpen);
	};
	let spoken: DesktopVoiceText;
	try {
		spoken = await desktopResult<DesktopVoiceText>({
			op: "voice.text",
			sessionId,
			source,
		});
	} catch (error) {
		// The slot moved mid-answer, or the source is gone: silence, not an error.
		console.warn(
			`[voice] nothing to speak: ${error instanceof Error ? error.message : String(error)}`,
		);
		putReadingBack();
		closeRequest();
		return false;
	}
	// The slot moved while the text was out: the old session is not spoken.
	if (useVoiceStore.getState().active?.session_id !== sessionId) {
		putReadingBack();
		closeRequest();
		return false;
	}
	/*
	 * A REPLAY PRESS, TALKING, PAUSE OR MUTE TOOK OVER WHILE `voice.text` WAS OUT:
	 * the run the ask belongs to is gone, so the words are dropped before any
	 * record claims them or the rig is asked to speak (review round 1, MINOR).
	 */
	if (options.epoch !== undefined && options.epoch !== runnerEpoch) {
		putReadingBack();
		closeRequest();
		return false;
	}
	const kind = source.kind === "gate" ? "gate" : "reply";
	rememberSpoken(spoken.text);
	/*
	 * THE CUT FLAG (plan §8): the server says whether the spoken text was cut at
	 * the cap, and the panel marks it. Absent means not cut - the backend slice
	 * that adds the field lands in parallel, so the missing case is the normal
	 * one until it ships.
	 */
	/*
	 * WRITTEN BEFORE THE RIG ANSWERS, AND UNDONE IF IT REFUSES: the record has to
	 * exist when `playback.started` arrives (`voiceEventEffects` admits a start
	 * only for a speak this window just issued, and the ended/interrupted marks
	 * need the message), which can beat the answer to this call. A refusal then
	 * puts back exactly what this write replaced, so it claims nothing.
	 */
	const before = useVoiceStore.getState();
	const restore = {
		messageId: source.kind === "message" ? source.messageId : "",
		at: Date.now(),
		lastSpoken: before.lastSpoken,
		entry:
			source.kind === "message" ? before.spoken[source.messageId] : undefined,
	};
	const readingBefore = before.reading;
	useVoiceStore.getState().setLastSpoken({
		sessionId,
		text: spoken.text,
		fullText: spoken.full_text,
		truncated: spokenTruncated(spoken),
		// A gate announcement is never a message's summary.
		...(source.kind === "message" ? { messageId: source.messageId } : {}),
		source: spokenSourceOf(spoken),
		muted: useVoiceStore.getState().rig?.muted === true,
		replay: options.replay === true,
		at: restore.at,
	});
	// Where the audio is, for the card's reading highlight (a message only).
	useVoiceStore.getState().setReading(
		source.kind === "message" && (spoken.segments?.length ?? 0) > 1
			? {
					sessionId,
					messageId: source.messageId,
					segments: spoken.segments ?? [],
					index: -1,
				}
			: null,
	);
	const mineReading = useVoiceStore.getState().reading;
	// A refusal puts back what was showing, unless another ask has set its own.
	const restoreReading = () => {
		if (useVoiceStore.getState().reading === mineReading)
			useVoiceStore
				.getState()
				.setReading(readingBefore ?? (clearedReading ? readingAtOpen : null));
	};
	let answer: { spoken: boolean; reason?: string } | undefined;
	try {
		answer = await bridge()?.speak({ text: spoken.text, kind });
	} catch (error) {
		/*
		 * A REJECTED SPEAK IS A REFUSAL: main's bridge can reject instead of answering
		 * `{spoken: false}` (the rig or page died between the ask and the answer).
		 * Left to propagate, the press or the queue runner would never see a refusal:
		 * `speakRequest` stays open, the record written above stays (`Speaking`), and
		 * the runner sits in `starting` until its 30 s bound. Undo this ask's record,
		 * close the request and answer false so every caller takes its refusal path.
		 */
		console.warn(
			`[voice] speak failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		if (restore.messageId) useVoiceStore.getState().restoreSpoken(restore);
		// What was playing keeps its position: a refused speak changed nothing.
		restoreReading();
		closeRequest();
		return false;
	}
	if (answer && !answer.spoken) {
		console.warn(`[voice] the rig did not speak: ${answer.reason ?? ""}`);
		if (restore.messageId) useVoiceStore.getState().restoreSpoken(restore);
		restoreReading();
		closeRequest();
		return false;
	}
	// VOICE WINS (design D6): the rig took the words, so the speech player's own
	// audio stops and its card reads "stopped early". After the refusal returns
	// above, so a refused speak silences nothing.
	if (answer) silenceSpeechForVoice();
	if (!request) return true;
	// No bridge (browser development): nothing will ever start.
	if (!answer) {
		closeRequest();
		return false;
	}
	/*
	 * Accepted: the audio starts on `playback.started`, which settles the request.
	 * A muted rig may play nothing observable, and a start that never comes must
	 * not leave "Speaking" up for good: the bound is the one `voiceEventEffects`
	 * already allows a start after a speak (measured there, not invented here).
	 */
	if (useVoiceStore.getState().rig?.muted === true) closeRequest();
	else setTimeout(closeRequest, PLAYBACK_START_WINDOW_MS);
	return true;
}

/**
 * REPLAY: say one message's spoken words again, on the person's press. The
 * request is a source reference like every other - the server picks the
 * paragraph again - so the renderer composes nothing, and a take is not owed an
 * answer, so no History row is touched.
 */
export async function replaySpoken(
	sessionId: string,
	messageId: string,
	epoch?: number,
): Promise<boolean> {
	return speakSource(
		sessionId,
		{ kind: "message", messageId },
		{ replay: true, ...(epoch === undefined ? {} : { epoch }) },
	);
}

/** A Replay press sits between reading the offer and its speak request opening. */
let replayPressClaimed = false;

/**
 * THE PRESS OF EVERY REPLAY (block, strip, History, footnote): a muted speaker is
 * unmuted first, because the person asked to hear it now (the strip's "Play"
 * word says so), then the message is said again. One door so the four cannot
 * drift in what pressing means. A press while unavailable (busy, not the holder,
 * paused) does nothing and claims nothing; the controls draw it `aria-disabled`.
 */
export async function pressReplay(
	sessionId: string,
	messageId: string,
): Promise<void> {
	/*
	 * THE CLAIM IS TAKEN BEFORE THE FIRST AWAIT. `speakRequest` (what makes every
	 * entry point read "busy") opens only inside `speakSource`, after the unmute's
	 * round trip, so without this a second press in that window sees muted + not
	 * busy and starts a second unmute and a second speak. Released as soon as the
	 * request is open (from then on `busy` is the guard) or on any way out.
	 */
	if (replayPressClaimed) return;
	const offerNow = () => {
		const offer = replayOffer(
			replayFactsOf(useVoiceStore.getState(), sessionId),
		);
		return offer && !offer.disabled ? offer : null;
	};
	if (!offerNow()) return;
	replayPressClaimed = true;
	let speaking: Promise<boolean>;
	// The press's own epoch, for putting the runner back only while it still owns it.
	let pressEpoch: number | null = null;
	// What the runner was doing before the press, to put back on a refusal.
	let previousRunner: "idle" | "starting" | "playing" = "idle";
	let playingId: string | null = null;
	// The automatic item whose speak the press's epoch bump drops, if one is out.
	let droppedAutomatic: VoiceQueueItem | null = null;
	try {
		if (useVoiceStore.getState().rig?.muted === true) {
			try {
				await setQwenMuted(false);
			} catch (error) {
				// The unmute was refused: the person is no better off for a take they
				// could not hear, and the state is what it was. Silence, not an error.
				console.warn(
					`[voice] could not unmute: ${error instanceof Error ? error.message : String(error)}`,
				);
				return;
			}
		}
		// The slot moved, the page paused or something else started meanwhile.
		if (!offerNow()) return;
		/*
		 * THE PRESS IS A BARGE-IN: the pressed message leaves the waiting queue and
		 * plays now. Whatever was playing (or just asked) is marked stopped by its
		 * OWN id - the rig's cancel for it is ignored while the replacement starts
		 * (`runner === "starting"`), and BYOK's `speak` stops the old audio first.
		 * The marks wait for the rig's acceptance: BYOK refuses before it stops the
		 * old audio, and then nothing was cut. When the Replay ends the runner
		 * continues the rest of the queue.
		 */
		const store = useVoiceStore.getState();
		playingId =
			store.playing?.sessionId === sessionId
				? store.playing.messageId
				: store.speakRequest?.sessionId === sessionId
					? store.speakRequest.messageId
					: null;
		previousRunner = runner;
		droppedAutomatic = previousRunner === "starting" ? automaticInFlight : null;
		runnerEpoch++;
		const epoch = runnerEpoch;
		pressEpoch = epoch;
		setRunner("starting");
		// `speakSource` answers a refusal for a rejected bridge speak itself, so
		// the refusal path below owns the runner restore for every way it fails.
		speaking = replaySpoken(sessionId, messageId, epoch);
	} finally {
		replayPressClaimed = false;
	}
	const accepted = await speaking;
	if (accepted) {
		/*
		 * THE RIG TOOK THE REPLAY: the pressed message leaves the waiting queue now
		 * (a refused press never touches the queue), the old audio is cut and its
		 * card says so.
		 */
		const now = useVoiceStore.getState();
		now.removeQueued(messageId);
		if (playingId !== null && playingId !== messageId) {
			now.markInterrupted(playingId);
			if (now.playing?.messageId === playingId) now.setPlaying(null);
		}
		// THE AUTOMATIC ITEM THIS PRESS TOOK OVER read the press's epoch as stale
		// and was dropped unspoken; its card says so (the person chose the one
		// they pressed, not a silent loss).
		if (droppedAutomatic !== null && droppedAutomatic.messageId !== messageId)
			now.markSkipped(droppedAutomatic);
		return;
	}
	/*
	 * REFUSED (or nothing to say): NOTHING WAS STOPPED - BYOK refuses before it
	 * cuts the old audio - so the runner goes back to what it was doing and the
	 * queue does not advance over audio that was never replaced. A clear, a stop or
	 * a LATER PRESS that took over meanwhile leaves the runner where it is: this
	 * press's epoch is no longer `runnerEpoch`, and restoring here put the older
	 * message back on the runner over the newer press's start.
	 */
	if (pressEpoch === runnerEpoch && runner === "starting") {
		/*
		 * NOTHING PLAYING: there is no audio for the restore to resume. A press over
		 * an automatic item's `voice.text` dropped that item (its ask is stale now),
		 * and audio that ended under the press has no further `ended` to advance the
		 * runner - restoring the old state would stall the queue for the 30 s start
		 * window. Go idle and take the next waiting message.
		 *
		 * `playing` alone cannot answer this: the playback's own `ended` under an
		 * open press is the old audio's tail and never reaches the store's mark, so
		 * the live activity is the witness that the rig is still speaking.
		 */
		const current = useVoiceStore.getState();
		if (current.playing === null || current.activity !== "speaking") {
			if (droppedAutomatic !== null && droppedAutomatic.messageId !== messageId)
				current.markSkipped(droppedAutomatic);
			setRunner("idle");
			void advanceQueue();
		} else {
			setRunner(previousRunner === "starting" ? "playing" : previousRunner);
		}
	}
}

/**
 * Open the OS microphone pane. Main owns the URL (a fixed constant); the
 * renderer names no scheme, so this is not the vetted `open-external` door.
 */
export async function openMicrophoneSettings(): Promise<void> {
	await bridge()?.openMicrophoneSettings();
}

/** Close the answering window on the holder's turn fold (pause, mute, talk, move). */
function closeWindow(sessionId: string | null): void {
	if (!sessionId) return;
	const state = turnsBySession.get(sessionId);
	if (!state?.run) return;
	turnsBySession.set(sessionId, { ...state, run: false });
}

/** Ask main to start the rig for the slot already held (the relaunch case). */
export async function startQwenRig(): Promise<void> {
	const status = await bridge()?.start();
	if (status) useVoiceStore.getState().setRig(status);
}

/**
 * THE STRIP'S TWO CONTROLS (design spec §4). Main owns both and answers with the
 * new status, which is mirrored at once so the chip and the buttons move
 * without waiting for a push (the push follows and agrees).
 *
 * PAUSE closes the app's hidden voice page: the microphone is released - which
 * is what lets this window dictate again - and the Gateway and the models stay
 * warm. Resume recreates the page through the same path as Retry.
 */
export async function pauseQwenVoice(): Promise<void> {
	// Pause closes the page: the playing audio is gone and the queue stops.
	stopRunner();
	useVoiceStore.getState().clearQueue();
	closeWindow(useVoiceStore.getState().active?.session_id ?? null);
	const status = await bridge()?.pause();
	if (status) useVoiceStore.getState().setRig(status);
}

export async function resumeQwenVoice(): Promise<void> {
	const status = await bridge()?.resume();
	if (status) useVoiceStore.getState().setRig(status);
}

/** Silence Qwen's own speech (the page's audio), not this app's. */
export async function setQwenMuted(muted: boolean): Promise<void> {
	// Muting silences what is owed: the waiting queue is cleared. The window
	// stays open, so arrivals while muted take today's muted path ("Muted").
	if (muted) {
		stopRunner();
		useVoiceStore.getState().clearQueue();
	}
	const status = await bridge()?.setMuted(muted);
	if (status) useVoiceStore.getState().setRig(status);
}

/**
 * A SPEECH PRESS IN THE HOLDER'S CONVERSATION IS A BARGE-IN (design D6, same as
 * typing): the voice playback stops and the waiting queue is dropped ("Not
 * played"). Only the conversation holding the voice is touched; a press in any
 * other conversation leaves voice alone.
 */
function bargeInVoice(sessionId: string | undefined): void {
	const state = useVoiceStore.getState();
	if (!sessionId || state.active?.session_id !== sessionId) return;
	const speaking =
		runner !== "idle" ||
		state.activity === "speaking" ||
		state.speakRequest !== null ||
		state.queue.length > 0;
	if (!speaking) return;
	stopRunner();
	state.clearQueue();
	closeWindow(sessionId);
	// The audio itself: main's own cut, the one the computer companion uses.
	void bridge()?.cancelPlayback?.();
}
registerVoiceSpeechLink({ bargeInVoice });

/* -------------------------------------------------------------------------- */
/* THE COMPONENT                                                               */
/* -------------------------------------------------------------------------- */

const QWEN_VOICE_FEED_PICK = [
	"voiceActive",
	"authoringReconnectRevision",
] as const;

export const QwenVoiceController: FC = () => {
	useVoiceSwitchSync();
	const status = useVoiceStatus();
	const activeSessionId = status.activeSessionId;
	// Subscribe only to voiceActive and reconnect ticks read by this controller.
	const feed = useDesktopFeed({ pick: QWEN_VOICE_FEED_PICK });
	const navigate = useNavigate();
	useEffect(() => {
		openSession = (sessionId) =>
			navigate(`/chat/${encodeURIComponent(sessionId)}`);
		// Settings routes open the dialog over the current view.
		const offRoute = registerVoiceRouteOpener((route) =>
			navigateOrOpenSettings(navigate, route),
		);
		return () => {
			openSession = null;
			offRoute();
		};
	}, [navigate]);

	/*
	 * THE PERSON'S VOLUME goes to main whenever it changes and once on mount (the
	 * saved value lives here, on this computer; main only holds it for the page
	 * it applies it to). A page recreated by a pause or a crash is re-sent the
	 * level by main itself, so this never has to chase the page.
	 */
	const volume = useVoiceOutputStore((s) => s.volume);
	useEffect(() => {
		void Promise.resolve(bridge()?.setVolume?.(volume)).catch(() => undefined);
	}, [volume]);

	/*
	 * "KEEP READING WHILE I TALK" goes to main the same way, on mount and on every
	 * change: the voice page stops its own audio at the detector's start, so main
	 * has to tell it. Off (the default) is pushed too, so a page main kept the
	 * switch for never outlives the person turning it off.
	 */
	const keepReading = useVoiceOutputStore((s) => s.keepReading);
	useEffect(() => {
		void Promise.resolve(bridge()?.setKeepReading?.(keepReading)).catch(
			() => undefined,
		);
	}, [keepReading]);

	// 1. The slot mirror: the feed's level frame goes into the one cache entry.
	const client = useQueryClient();
	useEffect(() => {
		if (status.enabled && feed.voiceActive !== undefined)
			applyVoiceActive(feed.voiceActive, client);
	}, [feed.voiceActive, client, status.enabled]);

	// 2. The rig mirror, and the takes main relays from the rig.
	const segmentClock = useRef<SpeechSegmentClock>({ startedAt: null });
	useEffect(() => {
		const rig = bridge();
		if (!rig) return;
		const setRig = (next: QwenVoiceStatus) =>
			useVoiceStore.getState().setRig(next);
		void rig.getStatus().then(setRig, () => undefined);
		const offStatus = rig.onStatus(setRig);
		const offTake = rig.onTake((take) => void onRigTake(take));
		const offByok = rig.onByok(applyByokMessage);
		/*
		 * THE RIG'S OWN AUDIO EVENTS (plan §8/§10): only the Gateway knows when
		 * sound is actually moving, so the header's "Hearing you" and "Speaking"
		 * come from here, and a finished reply plays the end tone. A cancelled
		 * playback clears the phase and stays silent.
		 */
		const offEvent = rig.onEvent((event) => {
			/*
			 * ONE DECISION, THEN THE SIDE EFFECTS (see `voiceEventEffects`): a
			 * playback event is applied only when it belongs to something this
			 * window is doing, and a tail from the conversation that lost the slot
			 * cannot raise a phase, a tick or the end cue here.
			 */
			const now = Date.now();
			const effects = voiceEventEffects(
				useVoiceStore.getState(),
				event.type,
				event.accepted,
				now,
				keepReadingOn(),
			);
			if (effects.activity !== undefined)
				useVoiceStore.getState().setActivity(effects.activity);
			/*
			 * THE PLAYBACK'S OWN CLOCK IS THIS WINDOW'S (design D2/D3, D9): "Reply
			 * ended" and "Interrupted at m:ss" are said for a fixed beat, and the
			 * interruption's second is the time between the two events AS THIS WINDOW
			 * SAW THEM. The Gateway's log time is not that clock - its `started` and
			 * `cancelled` records can share a second, which is why every interruption
			 * read "Stopped at 0:00".
			 */
			const at = Date.parse(event.at);
			const holder = useVoiceStore.getState().active?.session_id;
			if (holder && effects.playback !== null) {
				// A cancelled/ended event while a replacement is STARTING is the old
				// audio's tail (BYOK emits the cancel inside `speak()`): ignore it for
				// the runner and the store's card marks, unless it names the message
				// this request is for (a same-id restart).
				const replacing =
					runner === "starting" &&
					useVoiceStore.getState().speakRequest?.messageId !==
						useVoiceStore.getState().playing?.messageId;
				if (replacing && effects.playback !== "started") {
					// The old playback's tail; its card was marked by its own id at press.
				} else {
					useVoiceStore.getState().notePlayback(effects.playback, holder, now);
					if (effects.playback === "started") {
						setRunner("playing");
					} else if (runner === "playing" || runner === "idle") {
						// The audio finished or was cut: the run moves on.
						setRunner("idle");
						void advanceQueue();
					}
				}
			}
			/*
			 * THE PERSON TALKING STOPS EVERYTHING AND CLEARS THE WAITING QUEUE: the
			 * microphone needs quiet, and the summaries owed are dropped ("Not
			 * played") rather than read over them.
			 */
			if (effects.yields) {
				stopRunner();
				useVoiceStore.getState().clearQueue();
				// The one playing is cut; the store marks its card "stopped early"
				// from the rig's own cancel, and the answering window closes.
				closeWindow(holder ?? null);
			}
			/*
			 * A LONG TAKE IS DROPPED BY THE VAD (BRIEF-1): the segment never
			 * becomes a take, so the only evidence is its own duration against the
			 * cap. The strip says so instead of leaving a silent failure.
			 */
			if (Number.isFinite(at)) {
				const dropped = noteSpeechSegment(segmentClock.current, event.type, at);
				if (dropped !== null) useVoiceStore.getState().setDroppedTake(dropped);
			}
			/*
			 * THE END CUE NEEDS AN ACCEPTED RECEIPT **AND AN OPEN PLAYBACK THIS
			 * WINDOW ADMITTED** (review M1; QA round 4): the Gateway logs
			 * `playback.ended` even for a response this connection was not playing,
			 * and a tone for that would announce a reply that never happened here -
			 * including one that belonged to the conversation the person just left.
			 */
			if (effects.tone) void playReplyEndTone();
		});
		return () => {
			offStatus();
			offTake();
			offByok();
			offEvent();
		};
	}, []);

	// The launcher says "Switched." when the slot moves between two sessions.
	const lastSlot = useRef<string | null>(null);
	useEffect(() => {
		const next = activeSessionId ?? null;
		if (lastSlot.current !== null && next !== null && next !== lastSlot.current)
			markPhraseSpoken();
		lastSlot.current = next;
	}, [activeSessionId]);

	// 3. The speak trigger, on the slot holder's own stream.
	const watcher = useRef<VoiceStreamHandle | null>(null);
	useEffect(() => {
		if (!status.enabled || !activeSessionId) {
			speakSink = null;
			return;
		}
		speakSink = (source) =>
			source.kind === "message"
				? void readAloud(activeSessionId, source.messageId)
				: void speakSource(activeSessionId, source);
		const lostToastId = `voice-stream-lost:${activeSessionId}`; // i18n: ignore a toast de-duplication id, never rendered
		const handle = subscribeVoiceStream(
			activeSessionId,
			(input) => feedTurns(activeSessionId, input),
			(status) => {
				if (status === "recovered") {
					dismissToast(lostToastId);
					return;
				}
				if (status !== "exhausted") return;
				showWarningToast(t("ui.chat.voice.stream_lost"), {
					id: lostToastId,
					duration: Number.POSITIVE_INFINITY,
					action: {
						label: t("ui.chat.voice.stream_reconnect"),
						onClick: () => handle.retry(),
					},
				});
			},
		);
		watcher.current = handle;
		return () => {
			watcher.current = null;
			handle.dispose();
			dismissToast(lostToastId);
			speakSink = null;
			stopRunner();
			useVoiceStore.getState().clearQueue();
			resetTurnFlight(activeSessionId);
		};
	}, [status.enabled, activeSessionId]);

	/*
	 * THE WAY BACK FROM `exhausted`: a watcher that gave up is retried when the
	 * window regains focus and when the machine feed reconnects. `retry()` is a
	 * no-op unless the watcher is exhausted.
	 */
	useEffect(() => {
		const onFocus = () => watcher.current?.retry();
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, []);
	const feedReconnects = feed.authoringReconnectRevision;
	useEffect(() => {
		if (feedReconnects > 0) watcher.current?.retry();
	}, [feedReconnects]);

	return null;
};
