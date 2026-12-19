import { Send } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { KeyboardShortcut } from "@shared/components/common/keyboard-shortcut";
import { formatDuration, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { formatLongDuration } from "@shared/lib/long-dictation";
import { cn } from "@shared/lib/utils";

import {
	AudioRecordingWaveform,
	RecordingPulseDot,
} from "./audio-recording-waveform";
import { DICTATION_WAVEFORM_LAYOUT } from "./audio-recording-waveform-layout";

/**
 * Props for the AudioRecordingIndicator component
 */
type AudioRecordingIndicatorProps = {
	isRecording: boolean;
	/** True when an active long-dictation take is paused (mic stays open, timer frozen). */
	isPaused?: boolean;
	/** Borrowed from the recorder; absent while a press is preparing. */
	stream: MediaStream | null;
	/**
	 * Active recording duration in whole seconds (excludes paused intervals).
	 * When omitted during recording, an isolated 1 Hz leaf timer counts locally
	 * (reading `getElapsedMs` when provided).
	 */
	elapsedSeconds?: number;
	/**
	 * Lazy active-duration getter in ms (excludes paused intervals) polled inside
	 * the isolated 1 Hz leaf timer so ticking never re-renders the host composer.
	 */
	getElapsedMs?: () => number;
	/** Cumulative server-side VAD silence skipped in seconds; shown at >= 5 s. */
	silenceSkippedSecs?: number;
	/**
	 * The host draws a "Send recording" control beside Confirm, so the hint line
	 * names it. The one irreversible action of the three (it transcribes AND
	 * sends, with no review) is the one the line must not leave unnamed (UX
	 * round 1, U3). Off for the canvas editor, which has no such control.
	 */
	sendsNow?: boolean;
	/** Ask fields can be inset in a narrow drawer; let the shortcuts take a second line. */
	wrapHints?: boolean;
	/**
	 * The mic has been pressed and the recorder does not exist yet: the lane is
	 * drawn at its FINAL height with this sentence in its label row, so the press
	 * opens the block once and the handover to recording changes nothing (design
	 * round 3, D14; QA round 3, Q-1). `null` or absent means not preparing.
	 */
	preparingLabel?: string | null;
};

/** Threshold (seconds) above which the subtle silence-saved indicator renders. */
const SILENCE_SKIPPED_DISPLAY_MIN_SECS = 5;

/** Sub-second poll so whole-second transitions land promptly without 5 Hz React commits. */
const ELAPSED_POLL_MS = 250;

/**
 * Isolated leaf timer: commits only when the displayed whole second changes
 * (1 Hz) so ticking never re-renders the composer or waveform canvas.
 */
function FallbackElapsedReadout({
	paused,
	getElapsedMs,
}: {
	paused: boolean;
	getElapsedMs?: () => number;
}) {
	const [seconds, setSeconds] = useState(() =>
		getElapsedMs ? Math.floor(getElapsedMs() / 1000) : 0,
	);
	const accumulatedRef = useRef(0);
	useEffect(() => {
		if (getElapsedMs) {
			let lastSeconds = Math.floor(getElapsedMs() / 1000);
			setSeconds((prev) => (prev === lastSeconds ? prev : lastSeconds));
			if (paused) return;
			const tick = window.setInterval(() => {
				const next = Math.floor(getElapsedMs() / 1000);
				if (next !== lastSeconds) {
					lastSeconds = next;
					setSeconds(next);
				}
			}, ELAPSED_POLL_MS);
			return () => window.clearInterval(tick);
		}
		if (paused) return;
		const segmentStart = performance.now();
		const baseSeconds = accumulatedRef.current;
		let lastSeconds = baseSeconds;
		const tick = window.setInterval(() => {
			const next =
				baseSeconds + Math.floor((performance.now() - segmentStart) / 1000);
			if (next !== lastSeconds) {
				lastSeconds = next;
				accumulatedRef.current = next;
				setSeconds(next);
			}
		}, ELAPSED_POLL_MS);
		return () => {
			accumulatedRef.current = lastSeconds;
			window.clearInterval(tick);
		};
	}, [paused, getElapsedMs]);
	return (
		<span
			data-dictation-elapsed=""
			className="shrink-0 font-mono text-meta-sm tabular-nums text-ink-muted"
		>
			{formatLongDuration(seconds)}
		</span>
	);
}

const MIN_BAR_HEIGHT = 2; // Minimum height of a bar in pixels
const MAX_BAR_HEIGHT = 34; // Maximum height of a bar in pixels

/*
 * THE WAVEFORM'S LANE, spanning the composer's content width (see the render).
 * Full width on purpose, and it is the operator's feedback this direction
 * answers (via Aida, 2026-09-29 - the report read the old bounded strip, `w-28`,
 * as a partial line that ends mid-row): the lane IS the recording state's own
 * surface now, and the composer grows to hold it for as long as the take lasts.
 * `h-9` is `MAX_BAR_HEIGHT` plus the 1px breathing room a full-scale bar keeps
 * from each edge, so the loudest frame cannot be clipped by the canvas it is
 * drawn into.
 */
const WAVEFORM_CLASS = "block h-9 w-full text-accent";

/**
 * AudioRecordingIndicator component
 * Displays a visual indicator with animated waveform when audio is being recorded.
 */
export const AudioRecordingIndicator = ({
	isRecording,
	isPaused = false,
	stream,
	elapsedSeconds,
	getElapsedMs,
	silenceSkippedSecs = 0,
	sendsNow = false,
	wrapHints = false,
	preparingLabel = null,
}: AudioRecordingIndicatorProps): JSX.Element | null => {
	// Subscribe at render time so changing language does not restart the audio effect.
	useI18nLocale();

	const preparing = !isRecording && preparingLabel !== null;
	if (!isRecording && !preparing) {
		return null;
	}
	const paused = isRecording && isPaused;
	const showSilenceSkipped =
		!preparing && silenceSkippedSecs >= SILENCE_SKIPPED_DISPLAY_MIN_SECS;

	return (
		/*
		 * RECORDING IS A STATE OF THE COMPOSER, NOT A SCREEN THE COMPOSER
		 * BECOMES. The old treatment replaced the field with a bordered,
		 * full-width `bg-accent-wash` panel (this component took `flex-1` inside
		 * the box), so the draft the user was mid-thought in VANISHED at the
		 * press - the operator's report, and the thing the composer's field now
		 * stays mounted to prevent.
		 *
		 * Since the redesign (operator feedback via Aida, 2026-09-29) the state
		 * reads as a LANE ACROSS THE COMPOSER rather than a strip anchored to its
		 * leading edge: the waveform takes the field's own content column (`px-2`,
		 * the same inset the draft text above it is read at - design review round
		 * 1, D2), the label row sits over it, and the whole block stays borderless
		 * composer chrome - no wash, no border, the same step of ground the box
		 * itself uses. The draft still stays where it was; the lane grows the box
		 * for as long as the take lasts.
		 *
		 * The label row is the ONLY place the affordance is named. It used to live
		 * in the field's placeholder, which could speak it only while the field
		 * was EMPTY - so the empty-field state said it twice and the with-draft
		 * state, the common case, said it nowhere (agent/design/UX round 1,
		 * F1/D1/U1; the placeholder now keeps only the state's name). The keys
		 * render as `KeyboardShortcut` caps, the house idiom for a key named in a
		 * sentence (design/UX round 1, D8/U5). The controls keep their own row
		 * below (`Confirm recording`/`Cancel recording`), where the interrupt-slot
		 * geometry already reserves their boxes; this block is a status and
		 * carries no control.
		 *
		 * The dot keeps its pulsing ring (`RecordingPulseDot` documents what each
		 * half is for under `prefers-reduced-motion`), and the word is still the
		 * affordance's name: a state a screen reader user gets through the
		 * field's `aria-describedby` is a state that must read the same here.
		 */
		<div
			// `data-recording-indicator` stays the fact "a take is live": the
			// preparing block wears its own attribute so nothing that asks whether a
			// recording exists can read the press as one.
			{...(preparing
				? { "data-preparing-lane": "" }
				: {
						"data-recording-indicator": "",
						...(paused ? { "data-recording-paused": "" } : {}),
					})}
			className={cn(
				"mt-2 flex w-full min-w-0 flex-col gap-2 px-2",
				preparing || paused ? "text-ink-muted" : "text-accent",
			)}
		>
			<div
				className={cn(
					"flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1",
					wrapHints && "flex-wrap",
				)}
			>
				<RecordingPulseDot preparing={preparing} paused={paused} />
				{/*
				 * THE STATE IS ANNOUNCED, not merely painted: ONE persistent `<output>`
				 * (`role="status"`, polite live region) stays mounted across
				 * preparing -> recording -> paused -> recording so screen readers
				 * announce every transition while the 1 Hz elapsed timer remains
				 * outside the live region.
				 */}
				<output
					data-recording-status=""
					className={cn(
						"shrink-0 font-medium text-body-sm",
						preparing || paused ? "text-ink-muted" : "text-accent",
					)}
				>
					{preparing ? (
						<span data-preparing-indicator="">{preparingLabel}</span>
					) : paused ? (
						t("ui.chat.composer_media.paused")
					) : (
						t("ui.chat.composer_media.recording")
					)}
				</output>
				{!preparing &&
					(elapsedSeconds !== undefined ? (
						<span
							data-dictation-elapsed=""
							className="shrink-0 font-mono text-meta-sm tabular-nums text-ink-muted"
						>
							{formatLongDuration(elapsedSeconds)}
						</span>
					) : (
						<FallbackElapsedReadout
							paused={paused}
							getElapsedMs={getElapsedMs}
						/>
					))}
				{showSilenceSkipped && (
					<span
						data-silence-skipped=""
						className="max-w-full truncate whitespace-nowrap text-meta-sm text-ink-dim"
					>
						{t("ui.chat.composer_media.silence_skipped", {
							duration: formatDuration(silenceSkippedSecs),
						})}
					</span>
				)}
				<span
					className={cn(
						"ms-auto flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-body-sm text-ink-dim",
						// Not offered before there is anything to press them on; the
						// row keeps its height either way.
						preparing && "invisible",
					)}
				>
					<span className="flex items-center gap-1 whitespace-nowrap">
						<KeyboardShortcut shortcut="Enter" />
						{t("ui.chat.composer_media.confirms")}
					</span>
					<span aria-hidden="true">·</span>
					<span className="flex items-center gap-1 whitespace-nowrap">
						<KeyboardShortcut shortcut="Esc" />
						{t("ui.chat.composer_media.cancels")}
					</span>
					{sendsNow && (
						<>
							<span aria-hidden="true">·</span>
							<span className="flex items-center gap-1 whitespace-nowrap">
								<Send aria-hidden="true" className="size-3.5" />
								{t("ui.chat.composer_media.sends_now")}
							</span>
						</>
					)}
				</span>
			</div>
			{/*
			 * The canvas holds a graphic with no name of its own: the state and the
			 * keys both live in the row above, so the subtree is hidden wholesale.
			 * The wrapper - rather than `aria-hidden` on the canvas itself - is what
			 * satisfies `noAriaHiddenOnFocusable`, whose canvas model treats the
			 * element as focusable; the sibling `WaveformAnimation` hides its own
			 * drawing behind the same shape of wrapper.
			 */}
			<div aria-hidden="true">
				{preparing ? (
					// The waveform's own height, empty: the block is final-size before
					// the recorder exists.
					<div className={WAVEFORM_CLASS} />
				) : (
					<AudioRecordingWaveform
						isRecording={isRecording && !paused}
						stream={paused ? null : (stream ?? null)}
						{...DICTATION_WAVEFORM_LAYOUT}
						minBarHeight={MIN_BAR_HEIGHT}
						maxBarHeight={MAX_BAR_HEIGHT}
						className={WAVEFORM_CLASS}
					/>
				)}
			</div>
		</div>
	);
};

AudioRecordingIndicator.displayName = "AudioRecordingIndicator";
