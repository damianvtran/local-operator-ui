import { Send } from "lucide-react";

import { KeyboardShortcut } from "@shared/components/common/keyboard-shortcut";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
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
	/** Borrowed from the recorder; absent while a press is preparing. */
	stream: MediaStream | null;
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
	stream,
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
				: { "data-recording-indicator": "" })}
			className={cn(
				"mt-2 flex w-full min-w-0 flex-col gap-2 px-2",
				preparing ? "text-ink-muted" : "text-accent",
			)}
		>
			<div
				className={cn(
					"flex min-w-0 items-center gap-2",
					wrapHints && "flex-wrap",
				)}
			>
				<RecordingPulseDot preparing={preparing} />
				{preparing ? (
					/*
					 * THE STATE IS ANNOUNCED, not merely painted: the words are only
					 * announced if they ARE a live region - an `<output>`, this file's
					 * spelling of `role="status"`. No pulse and no waveform yet: the one
					 * indeterminate element on the surface is the ring on the mic's own
					 * busy face (branding 5).
					 */
					<output
						data-preparing-indicator=""
						className="shrink-0 font-medium text-body-sm text-ink-muted"
					>
						{preparingLabel}
					</output>
				) : (
					<span className="shrink-0 font-medium text-body-sm text-accent">
						{t("ui.chat.composer_media.recording")}
					</span>
				)}
				<span
					className={cn(
						"ms-auto flex min-w-0 items-center gap-1.5 text-body-sm text-ink-dim",
						wrapHints && "flex-wrap",
						// Not offered before there is anything to press them on; the
						// row keeps its height either way.
						preparing && "invisible",
					)}
				>
					<span className="flex items-center gap-1">
						<KeyboardShortcut shortcut="Enter" />
						{t("ui.chat.composer_media.confirms")}
					</span>
					<span aria-hidden="true">·</span>
					<span className="flex items-center gap-1">
						<KeyboardShortcut shortcut="Esc" />
						{t("ui.chat.composer_media.cancels")}
					</span>
					{sendsNow && (
						<>
							<span aria-hidden="true">·</span>
							<span className="flex items-center gap-1">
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
						isRecording={isRecording}
						stream={stream ?? null}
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
