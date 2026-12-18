/**
 * THE SPOKEN SUMMARY, DRAWN AT THE END OF THE MESSAGE (design placement C).
 *
 * With voice on, the agent ends a voiced reply with a `Spoken:` paragraph and
 * the server speaks that paragraph instead of the reply's first 800 characters.
 * The paragraph stays in the stored message, so the transcript draws it here as
 * a quiet labelled block - what the person heard, beside what they can read -
 * rather than as a raw "Spoken: ..." line of prose. The block's states and the
 * detection rule are pure (`spoken-summary-model.ts`, `spoken-summary.ts`).
 *
 * THE BLOCK CLAIMS ONLY WHAT HAPPENED. It exists only when the message has the
 * paragraph (never invented), reads "Spoken summary" with no control when voice
 * is off or this window did not speak the message, and "Spoken aloud" with
 * Replay only for a message this window spoke from the summary and whose audio
 * the rig has not refused: from the request until playback starts it reads
 * "Speaking", and a refused speak puts the record back (`speakSource`). The
 * label is one polite live region, so a screen reader hears the same sequence
 * the eye sees; Replay stays mounted (`aria-disabled`) while a take plays so a
 * keyboard press does not lose its focus.
 *
 * Tokens only: `bg-sunken`, `border-hairline`, `text-ink`/`text-ink-dim`, no
 * accent and no stripe - it is a record, not an alert.
 */

import { openSettings } from "@features/settings/settings-dialog-store";
import {
	speakGateOffersSetup,
	speakGateReason,
	useSpeakBinding,
	useSpeakDismissal,
	useSpeechGate,
} from "@shared/components/common/speak-control";
import { Spinner } from "@shared/components/common/spinner";
import { Button } from "@shared/components/ui/button";
import { type WithoutParams, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { clipForSpeech } from "@shared/lib/speech-clip";
import { cn } from "@shared/lib/utils";
import {
	bargeInVoiceFor,
	noteSummarySpeechKey,
} from "@shared/lib/voice-speech-link";
import {
	fetchSpeechFor,
	selectionSpeechKey,
	useSpeechStore,
} from "@shared/store/speech-store";
import { Play, RotateCcw, Square, Volume2, VolumeX } from "lucide-react";
import { type FC, Fragment, useEffect, useId, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { pressReplay } from "./qwen-voice-controller";
import { type ReadAlong, readAlong, readStateOf } from "./read-along";
import {
	type ReplayOffer,
	type SpokenBlockTone,
	replayFactsOf,
	replayOffer,
	replayWhat,
	replyNote,
	spokenBlockView,
	spokenFactsOf,
	summaryPlayView,
} from "./spoken-summary-model";
import { useVoiceStore } from "./voice-store";

const LABEL: Record<Exclude<SpokenBlockTone, "queued">, WithoutParams> = {
	upcoming: "ui.chat.voice.summary_upcoming",
	speaking: "ui.chat.voice.summary_speaking",
	spoken: "ui.chat.voice.summary_label",
	skipped: "ui.chat.voice.summary_not_played",
	stopped: "ui.chat.voice.summary_stopped",
	muted: "ui.chat.voice.summary_muted",
	cut: "ui.chat.voice.summary_cut",
	error: "ui.chat.voice.summary_error",
	static: "ui.chat.voice.summary_static",
};

/** What this message's block and footnote read from the store. */
function useSpokenFacts(sessionId: string | undefined, messageId: string) {
	/*
	 * ONE derivation (`spokenFactsOf`), the same one the state table's tests call.
	 * The selector's members are primitives (plus the stable `entry` reference)
	 * and `queuePos` is carried as a string: a fresh object would fail the shallow
	 * compare on every store tick, making `getSnapshot` unstable for React.
	 */
	const facts = useVoiceStore(
		useShallow((s) => {
			const f = spokenFactsOf(s, sessionId, messageId);
			return {
				voiceHere: f.voiceHere,
				voiceOff: f.voiceOff,
				answerOwed: f.answerOwed,
				entry: f.entry,
				playingThis: f.playingThis,
				requested: f.requested,
				muted: f.muted,
				paused: f.paused,
				queued: f.queued,
				queuePos: f.queuePos ? `${f.queuePos.pos}:${f.queuePos.total}` : "",
				skipped: f.skipped,
				stopsCurrent: f.stopsCurrent,
			};
		}),
	);
	return useMemo(() => {
		const [pos, total] = facts.queuePos.split(":").map(Number);
		return {
			...facts,
			queuePos: facts.queuePos ? { pos, total } : undefined,
		};
	}, [facts]);
}

/**
 * What Replay is for one conversation right now - the ONE rule
 * (`replayOffer`) as a hook, for the History rows and the strip, which sit
 * outside the block. `null`: not offered.
 */
export function useReplayOffer(
	sessionId: string | undefined,
): ReplayOffer | null {
	// A string key so the selector returns a primitive, stable between renders.
	const key = useVoiceStore((s) => {
		const offer = replayOffer(replayFactsOf(s, sessionId));
		return offer
			? `${offer.word}:${offer.disabled ? 1 : 0}:${offer.voiceOff ? 1 : 0}`
			: "";
	});
	return useMemo(
		() =>
			key === ""
				? null
				: {
						word: key.startsWith("play") ? "play" : "replay",
						disabled: key.split(":")[1] === "1",
						voiceOff: key.endsWith(":1"),
					},
		[key],
	);
}

/**
 * The quiet text button the block and the footnote carry. Unavailable is
 * `aria-disabled`, not `disabled`: it keeps its place in the tab order and the
 * focus the press gave it, and a press does nothing. `className` places it: the
 * block pushes it to the trailing edge, the footnote leaves it beside its note.
 */
const ReplayButton: FC<{
	onPress: () => void;
	word: WithoutParams;
	icon: "replay" | "play";
	isSmallView: boolean;
	disabled?: boolean;
	/** What the control replays (the spoken text), for its accessible name. */
	what?: string;
	/** A press stops the one now speaking (`replay_stops_current`). */
	stopsCurrent?: boolean;
	/** Voice is off: inert, and its name says so (`replay_voice_off`). */
	voiceOff?: boolean;
	className?: string;
}> = ({
	onPress,
	word,
	icon,
	isSmallView,
	disabled = false,
	what,
	stopsCurrent = false,
	voiceOff = false,
	className,
}) => {
	/*
	 * THE ACCESSIBLE NAME SAYS WHAT IT REPLAYS, AND WHETHER IT STOPS THE ONE NOW
	 * SPEAKING: in a list of identical "Replay" buttons a screen reader needs the
	 * words. The quote is cut to ~48 characters as the prototype's own label was
	 * (`short(text, 48)`), and its closing full stops are dropped so the notes'
	 * ". " join never reads as a double period.
	 */
	const label = [
		what ? `${t(word)}: ${replayWhat(what)}` : t(word),
		stopsCurrent ? t("ui.chat.voice.replay_stops_current") : "",
		voiceOff ? t("ui.chat.voice.replay_voice_off") : "",
	]
		.filter(Boolean)
		.join(". ");
	return (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			data-spoken-control={icon}
			aria-label={label}
			title={voiceOff ? t("ui.chat.voice.replay_voice_off") : t(word)}
			aria-disabled={disabled || undefined}
			onClick={disabled ? undefined : onPress}
			className={cn(
				"h-6 shrink-0 gap-1 px-1.5 text-meta text-ink-muted aria-disabled:cursor-default aria-disabled:opacity-50",
				className,
			)}
		>
			{icon === "replay" ? (
				<RotateCcw aria-hidden="true" />
			) : (
				<Play aria-hidden="true" />
			)}
			<span className={cn(isSmallView && "sr-only")}>{t(word)}</span>
		</Button>
	);
};

export type SpokenSummaryBlockProps = {
	sessionId: string | undefined;
	/** The message's record id: what the server resolves, and the store's key. */
	messageId: string;
	/** The paragraph's words, label removed; empty while it has just begun. */
	summary: string;
	streaming: boolean;
	isSmallView?: boolean;
};

/**
 * THE CARD'S OWN PLAY FOR A CHAT WITHOUT THE VOICE SLOT (design D3, D5).
 *
 * The summary text is already written; this reads ONLY that text, through the
 * one speech player the speaker icon and selection Speak use
 * (`useSpeechStore().speak`, keyed by `selectionSpeechKey(scope, text)`), so it
 * needs no voice slot, no microphone and never turns voice on. The gate is the
 * same `speaking-aloud` reading the speaker icon disables on, so the two can
 * never disagree; its reason line sits under the text, with the Settings link
 * on the sign-in arm only.
 */
const SpeechPathPlay: FC<{
	sessionId: string | undefined;
	messageId: string;
	summary: string;
	isSmallView: boolean;
}> = ({ sessionId, messageId, summary, isSmallView }) => {
	useI18nLocale();
	const binding = useSpeakBinding(sessionId ?? null);
	const gate = useSpeechGate();
	const { text } = clipForSpeech(summary);
	const scope = sessionId ?? "";
	const key = selectionSpeechKey(scope, text);
	/*
	 * Publish the key so the voice queue's dedupe can tell this message was
	 * already read through the speech player (design D6: read once).
	 */
	useEffect(() => {
		noteSummarySpeechKey(messageId, key);
	}, [messageId, key]);
	/*
	 * The card's audio cannot outlive its only Stop: when the card goes away (the
	 * row is windowed out, the chat switches, voice takes the lane over and the
	 * lane card replaces this one) its key's playback and fetch are dismissed.
	 */
	useSpeakDismissal(key);
	const loading = useSpeechStore((s) => s.loadingKey === key);
	const playing = useSpeechStore((s) => s.playingKey === key);
	const outcome = useSpeechStore((s) => s.keyOutcomes[key]);
	const view = summaryPlayView({
		loading,
		playing,
		outcome,
		gateBlocked: !gate.canSpeakAloud,
	});
	const reason = speakGateReason(gate);
	/*
	 * Pressing the dimmed Play does nothing but say why (design §5): the reason
	 * goes to the card's one polite live region. `nudge` counts the presses so a
	 * second press, with the same sentence, still changes the region's text and
	 * is announced again.
	 */
	const [nudge, setNudge] = useState(0);
	const stop = () => {
		const store = useSpeechStore.getState();
		if (store.playingKey === key) store.stopSpeech();
		else store.dismiss(key);
	};
	const press = () => {
		if (view.control === "stop") {
			stop();
			return;
		}
		if (view.disabled) {
			setNudge((n) => n + 1);
			return;
		}
		bargeInVoiceFor(sessionId);
		/*
		 * ROUTE: `useSpeakBinding` is the one rule every speak surface shares - a
		 * Radient account reads through the conversation's agent voice, exactly
		 * like the speaker icon; with only a pinned ElevenLabs key the binding is
		 * null and the press takes the agent-less speech route, which the backend
		 * serves from the pinned provider.
		 */
		void useSpeechStore.getState().speak(key, fetchSpeechFor(binding, text));
	};
	const word =
		view.control === "play"
			? "ui.chat.voice.play"
			: view.control === "stop"
				? "ui.chat.voice.summary_stop"
				: view.control === "retry"
					? "ui.chat.voice.summary_try_again"
					: "ui.chat.voice.replay";
	const aria =
		view.control === "play"
			? t("ui.chat.voice.play_summary_aria")
			: view.control === "stop"
				? t("ui.chat.voice.stop_summary_aria")
				: `${t(word)}: ${replayWhat(summary)}`;
	const label = view.error
		? t("ui.chat.voice.summary_error")
		: view.control === "stop" && loading
			? t("ui.chat.voice.summary_loading")
			: view.control === "stop"
				? t("ui.chat.voice.summary_speaking")
				: view.control === "replay" && view.tone === "stopped"
					? t("ui.chat.voice.summary_stopped")
					: view.control === "replay"
						? t("ui.chat.voice.summary_label")
						: t("ui.chat.voice.summary_static");
	const reasonId = useId();
	const base = playing
		? t("ui.chat.voice.live_playing")
		: outcome === "finished"
			? t("ui.chat.voice.live_done")
			: outcome === "stopped"
				? t("ui.chat.voice.live_stopped")
				: outcome === "error"
					? t("ui.chat.voice.summary_error")
					: "";
	// A trailing no-break space on every other press changes the text without
	// changing what is read.
	const announce =
		nudge > 0 && view.disabled && reason
			? `${reason}${nudge % 2 === 0 ? "\u00A0" : ""}`
			: base;
	return (
		<section
			data-spoken-summary={view.tone}
			data-spoken-speech-play=""
			aria-label={t("ui.chat.voice.summary_static")}
			className="mt-3 rounded-md border border-hairline bg-sunken px-3 py-2"
		>
			<div className="flex min-h-6 items-center gap-1.5 text-meta text-ink-dim">
				{loading ? (
					<Spinner size="xs" />
				) : (
					<Volume2
						aria-hidden="true"
						className={cn(
							"size-3 shrink-0",
							// Reduced motion keeps the icon still; the label says the rest.
							playing && "text-accent motion-safe:animate-pulse",
						)}
					/>
				)}
				{/* A plain span: the sr-only region below is the card's ONE live
				    region, so the label is not read twice. */}
				<span className={cn("min-w-0 truncate", view.error && "text-danger")}>
					{label}
				</span>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					data-spoken-control={
						view.control === "stop"
							? "stop"
							: view.control === "play"
								? "play"
								: "replay"
					}
					aria-label={aria}
					aria-disabled={view.disabled || undefined}
					aria-describedby={reason ? reasonId : undefined}
					title={aria}
					onClick={press}
					onKeyDown={(event) => {
						// Esc on a focused Stop stops it (design §5); anywhere else it is
						// left to whatever owns it.
						if (event.key !== "Escape" || view.control !== "stop") return;
						event.preventDefault();
						event.stopPropagation();
						stop();
					}}
					className="ms-auto h-6 shrink-0 gap-1 px-1.5 text-meta text-ink-muted aria-disabled:cursor-default aria-disabled:opacity-50"
				>
					{view.control === "stop" ? (
						<Square aria-hidden="true" />
					) : view.control === "play" ? (
						<Play aria-hidden="true" />
					) : (
						<RotateCcw aria-hidden="true" />
					)}
					<span className={cn(isSmallView && "sr-only")}>{t(word)}</span>
				</Button>
			</div>
			{summary !== "" && (
				<p className="mt-0.5 whitespace-pre-line break-words text-body-sm text-ink">
					{summary}
				</p>
			)}
			{reason && (
				<p
					id={reasonId}
					data-spoken-reason=""
					className="mt-1 text-meta text-ink-dim"
				>
					{reason}
					{speakGateOffersSetup(gate) && (
						<>
							{" · "}
							<button
								type="button"
								className="text-accent underline underline-offset-2 hover:no-underline"
								onClick={() => openSettings({ panel: "voice" })}
							>
								{t("ui.chat.voice.setup_speech_link")}
							</button>
						</>
					)}
				</p>
			)}
			<output className="sr-only" aria-live="polite">
				{announce}
			</output>
		</section>
	);
};

/**
 * THE SUMMARY'S WORDS, with the part now being read marked. `index` is the piece
 * the page reported started; each part is done (dimmed), now (washed and a touch
 * heavier) or next (plain). `aria-current` marks the one being read for a person
 * browsing the card, and nothing is announced as it moves: the card's own live
 * region already says Speaking and Spoken aloud, and a screen reader reading
 * every piece over the audio would talk across the voice.
 */
const ReadingText: FC<{ along: ReadAlong; index: number }> = ({
	along,
	index,
}) => (
	<>
		{along.parts.map((part, n) => {
			const state = readStateOf(along, n, index);
			return (
				// biome-ignore lint/suspicious/noArrayIndexKey: the parts are a fixed tiling of one text, never reordered
				<Fragment key={n}>
					<span
						className="lo-read-part"
						data-read={state}
						aria-current={state === "now" ? "true" : undefined}
					>
						{part.text}
					</span>
					{part.gap}
				</Fragment>
			);
		})}
	</>
);

export const SpokenSummaryBlock: FC<SpokenSummaryBlockProps> = ({
	sessionId,
	messageId,
	summary,
	streaming,
	isSmallView = false,
}) => {
	useI18nLocale();
	const facts = useSpokenFacts(sessionId, messageId);
	const view = spokenBlockView({ ...facts, streaming });
	const press = () => {
		if (sessionId) void pressReplay(sessionId, messageId);
	};
	// The reading highlight: only while the voice is saying THIS card, and only
	// once the page has reported a piece (index -1 draws the plain text).
	const reading = useVoiceStore((s) =>
		s.reading !== null &&
		s.reading.sessionId === sessionId &&
		s.reading.messageId === messageId
			? s.reading
			: null,
	);
	const segments = reading?.segments;
	const speaking = view.tone === "speaking";
	const along = useMemo(
		() => (speaking && segments ? readAlong(summary, segments) : null),
		[speaking, segments, summary],
	);
	// The piece the page reported (-1 before the first draws the plain text).
	const readIndex = reading?.index ?? -1;
	const label =
		view.tone === "queued"
			? t("ui.chat.voice.summary_queued", {
					n: String(view.queue?.pos ?? 0),
					m: String(view.queue?.total ?? 0),
				})
			: t(LABEL[view.tone]);
	if (view.speechPath)
		return (
			<SpeechPathPlay
				sessionId={sessionId}
				messageId={messageId}
				summary={summary}
				isSmallView={isSmallView}
			/>
		);
	return (
		<section
			data-spoken-summary={view.tone}
			data-spoken-voice-off={view.voiceOff ? "" : undefined}
			aria-label={t("ui.chat.voice.summary_static")}
			className="mt-3 rounded-md border border-hairline bg-sunken px-3 py-2"
		>
			<div className="flex min-h-6 items-center gap-1.5 text-meta text-ink-dim">
				{view.tone === "muted" ||
				view.tone === "skipped" ||
				view.tone === "static" ? (
					<VolumeX aria-hidden="true" className="size-3 shrink-0" />
				) : (
					<Volume2 aria-hidden="true" className="size-3 shrink-0" />
				)}
				{/* The label is the block's one live region (`<output>`, this file's
				    spelling of role=status): To be spoken, Speaking, Spoken aloud. */}
				<output className="min-w-0 truncate">{label}</output>
				{view.control && (
					<ReplayButton
						onPress={press}
						word={
							view.control === "play"
								? "ui.chat.voice.play"
								: "ui.chat.voice.replay"
						}
						icon={view.control}
						isSmallView={isSmallView}
						disabled={view.disabled}
						what={summary}
						stopsCurrent={view.stopsCurrent}
						voiceOff={view.voiceOff}
						// Logical, so the trailing edge is the left in a right-to-left locale.
						className="ms-auto"
					/>
				)}
			</div>
			{view.voiceOff && (
				<p
					data-spoken-voice-off-note=""
					className="mt-1 text-meta text-ink-dim"
				>
					{t("ui.chat.voice.replay_voice_off")}
				</p>
			)}
			{summary !== "" && (
				<p
					data-spoken-reading={
						along && reading && reading.index >= 0 ? "" : undefined
					}
					className="mt-0.5 whitespace-pre-line break-words text-body-sm text-ink"
				>
					{along && readIndex >= 0 ? (
						<ReadingText along={along} index={readIndex} />
					) : (
						summary
					)}
				</p>
			)}
		</section>
	);
};

/**
 * THE FALLBACK'S FOOTNOTE (frame 10): a reply the server spoke from its own text
 * has no summary block to carry Replay, so its footnote does - "Spoken aloud"
 * (or the existing cut wording when the audio was cut), with the same Replay.
 * Rendered for every `source: "reply"` entry; voice off keeps the button inert
 * with its note, and a held or paused conversation offers none.
 */
export const SpokenReplyNote: FC<{
	sessionId: string | undefined;
	messageId: string;
	/** The reply's words, for the Replay's accessible name (as a card's summary is). */
	what?: string;
	isSmallView?: boolean;
}> = ({ sessionId, messageId, what, isSmallView = false }) => {
	useI18nLocale();
	const { entry, stopsCurrent } = useSpokenFacts(sessionId, messageId);
	const offer = useReplayOffer(sessionId);
	// What the rig actually said for this reply, when this window still holds
	// it; the reply's text is the fallback (an older server, a reloaded window).
	const spokenText = useVoiceStore((s) =>
		s.lastSpoken?.sessionId === sessionId &&
		s.lastSpoken?.messageId === messageId
			? s.lastSpoken.text
			: undefined,
	);
	const note = replyNote(entry);
	if (!note) return null;
	return (
		<p
			data-spoken-reply-note=""
			className="mt-2 flex min-h-6 items-center gap-1.5 text-meta text-ink-dim"
		>
			<Volume2 aria-hidden="true" className="size-3 shrink-0" />
			<span className="min-w-0 truncate">
				{note.cut
					? t("ui.chat.voice.spoken_part_note")
					: t("ui.chat.voice.spoken_reply_note")}
			</span>
			{offer && (
				// Beside its note, not at the far edge: it belongs to the line.
				<ReplayButton
					onPress={() => {
						if (sessionId) void pressReplay(sessionId, messageId);
					}}
					word={
						offer.word === "play"
							? "ui.chat.voice.play"
							: "ui.chat.voice.replay"
					}
					icon={offer.word}
					isSmallView={isSmallView}
					disabled={offer.disabled}
					what={spokenText ?? what}
					stopsCurrent={stopsCurrent}
					voiceOff={offer.voiceOff}
				/>
			)}
			{offer?.voiceOff && (
				<span data-spoken-voice-off-note="" className="min-w-0 truncate">
					{t("ui.chat.voice.replay_voice_off")}
				</span>
			)}
		</p>
	);
};
