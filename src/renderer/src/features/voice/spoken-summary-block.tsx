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

import { Button } from "@shared/components/ui/button";
import { type WithoutParams, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Play, RotateCcw, Volume2, VolumeX } from "lucide-react";
import { type FC, useMemo } from "react";
import { pressReplay } from "./qwen-voice-controller";
import {
	type ReplayOffer,
	type SpokenBlockTone,
	replayFactsOf,
	replayOffer,
	replyNote,
	spokenBlockView,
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
	static: "ui.chat.voice.summary_static",
};

/** What this message's block and footnote read from the store. */
function useSpokenFacts(sessionId: string | undefined, messageId: string) {
	const voiceHere = useVoiceStore(
		(s) => sessionId !== undefined && s.active?.session_id === sessionId,
	);
	const entry = useVoiceStore((s) => s.spoken[messageId]);
	const playingThis = useVoiceStore(
		(s) =>
			s.activity === "speaking" &&
			s.lastSpoken?.messageId === messageId &&
			s.lastSpoken.sessionId === sessionId,
	);
	const requested = useVoiceStore(
		(s) =>
			s.speakRequest?.messageId === messageId &&
			s.speakRequest.sessionId === sessionId,
	);
	const muted = useVoiceStore((s) => s.rig?.muted === true);
	const paused = useVoiceStore((s) => s.rig?.paused === true);
	const voiceOff = useVoiceStore(
		(s) => s.active === undefined || s.active === null,
	);
	const queued = useVoiceStore(
		(s) =>
			s.run !== null && s.queue.some((item) => item.messageId === messageId),
	);
	const queuePos = useVoiceStore((s) => {
		if (s.run === null) return null;
		const index = s.queue.findIndex((item) => item.messageId === messageId);
		if (index < 0) return null;
		// "Up next · n of m" counts the WHOLE run: the one playing is `run.pos`,
		// the first waiting one is `run.pos + 1`.
		return `${s.run.pos + index + 1}:${s.run.total}`;
	});
	const skipped = useVoiceStore((s) => s.skipped[messageId] !== undefined);
	// A Replay press stops what is playing now, so its name says so.
	// A Replay press stops whatever is playing or asked for, unless it is this
	// message itself (a repeated press is a restart, not a barge-in elsewhere).
	const stopsCurrent = useVoiceStore(
		(s) =>
			(s.activity === "speaking" &&
				s.lastSpoken?.messageId !== undefined &&
				s.lastSpoken.messageId !== messageId) ||
			(s.speakRequest !== null && s.speakRequest.messageId !== messageId),
	);
	const answerOwed = useVoiceStore(
		(s) => s.exchange?.kind === "working" && s.exchange.sessionId === sessionId,
	);
	const queue = useMemo(() => {
		if (queuePos === null) return undefined;
		const [pos, total] = queuePos.split(":").map(Number);
		return { pos, total };
	}, [queuePos]);
	return {
		voiceHere,
		entry,
		playingThis,
		requested,
		muted,
		paused,
		voiceOff,
		queued,
		queue,
		skipped,
		stopsCurrent,
		answerOwed,
	};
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
	 * words; the prototype's own label (`replay spoken summary: <text>. Stops the
	 * one now speaking`).
	 */
	const label = [
		what ? `${t(word)}: ${what}` : t(word),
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
	const label =
		view.tone === "queued"
			? t("ui.chat.voice.summary_queued", {
					n: String(view.queue?.pos ?? 0),
					m: String(view.queue?.total ?? 0),
				})
			: t(LABEL[view.tone]);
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
				<p className="mt-0.5 whitespace-pre-line break-words text-body-sm text-ink">
					{summary}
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
	isSmallView?: boolean;
}> = ({ sessionId, messageId, isSmallView = false }) => {
	useI18nLocale();
	const { entry, stopsCurrent } = useSpokenFacts(sessionId, messageId);
	const offer = useReplayOffer(sessionId);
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
					: t("ui.chat.voice.summary_label")}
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
