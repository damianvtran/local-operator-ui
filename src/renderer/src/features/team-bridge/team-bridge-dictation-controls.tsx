import { Spinner } from "@shared/components/common/spinner";
import { Button } from "@shared/components/ui/button";
import { useRecordingShortcutLabel } from "@shared/hooks/use-recording-shortcut";
import { resolvePushToTalkBinding } from "@shared/hooks/use-speech-to-text-manager";
import { formatDuration, isolateLtr, t } from "@shared/i18n";
import { formatLongDuration } from "@shared/lib/long-dictation";
import {
	type RadientSpeechBlock,
	speechUnavailableReason,
} from "@shared/lib/speech-gate";
import { cn } from "@shared/lib/utils";
import { Check, CircleAlert, Mic, Pause, Play, X } from "lucide-react";
import { useEffect, useState } from "react";
import { recordingHintParts } from "../../../../shared/recording-shortcut";
import { rendererPlatform } from "../../mini-view/renderer-platform";
import {
	AudioRecordingWaveform,
	RecordingPulseDot,
} from "../chat/components/audio-recording-waveform";
import type { useTeamBridgeDictation } from "./use-team-bridge-dictation";

type Dictation = ReturnType<typeof useTeamBridgeDictation>;
export type TeamBridgeRecordingProbe = {
	canUseRadientSpeech: boolean;
	speechBlock: RadientSpeechBlock;
};

/** Sub-second poll so whole-second transitions land promptly without 5 Hz React commits. */
const ELAPSED_POLL_MS = 200;

/**
 * A take's elapsed time as `m:ss` (under 1h) or `h:mm:ss` (at >= 1h). A numeral
 * in the machine register rather than a sentence: there is no copy to translate,
 * and the strip's label beside it is what says what the number is.
 */
const formatElapsedSeconds = (totalSeconds: number): string =>
	formatLongDuration(totalSeconds);

type RecordingElapsedReadoutProps = {
	getElapsedMs?: () => number;
	elapsedSeconds?: number;
	paused?: boolean;
};

/**
 * Isolated leaf timer: commits only when the displayed whole second changes
 * (1 Hz) so ticking never re-renders the composer, waveform, or thread pane.
 */
function RecordingElapsedReadout({
	getElapsedMs,
	elapsedSeconds,
	paused,
}: RecordingElapsedReadoutProps) {
	const [seconds, setSeconds] = useState(() =>
		elapsedSeconds !== undefined
			? elapsedSeconds
			: Math.floor((getElapsedMs?.() ?? 0) / 1000),
	);
	useEffect(() => {
		if (elapsedSeconds !== undefined) return;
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
		const started = performance.now();
		let lastSeconds = 0;
		const tick = window.setInterval(() => {
			const next = Math.floor((performance.now() - started) / 1000);
			if (next !== lastSeconds) {
				lastSeconds = next;
				setSeconds(next);
			}
		}, ELAPSED_POLL_MS);
		return () => window.clearInterval(tick);
	}, [elapsedSeconds, getElapsedMs, paused]);
	return (
		<span
			data-dictation-elapsed=""
			className="shrink-0 font-mono text-meta-sm tabular-nums text-ink-muted"
		>
			{formatElapsedSeconds(elapsedSeconds ?? seconds)}
		</span>
	);
}

export function TeamBridgeDictationFailure({
	dictation,
}: { dictation: Dictation }) {
	const notice = dictation.voiceLockNotice;
	if (dictation.failure === null && notice === null) return null;
	return (
		<div className="flex flex-col gap-1">
			{notice !== null && (
				<div
					data-voice-lock-notice={notice.kind}
					role={notice.kind === "warning" ? "alert" : "status"}
					className={cn(
						"flex items-center gap-2 rounded-md px-2 py-1 text-body-sm",
						notice.kind === "warning"
							? "border border-warning-border bg-warning-wash text-ink"
							: "text-ink-muted",
					)}
				>
					{notice.kind === "warning" && (
						<CircleAlert
							aria-hidden="true"
							className="size-3.5 shrink-0 text-warning"
						/>
					)}
					<span className="min-w-0 flex-1">{notice.message}</span>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label={t("ui.common.actions.dismiss")}
						onClick={dictation.dismissVoiceLockNotice}
					>
						<X aria-hidden="true" className="size-3.5" />
					</Button>
				</div>
			)}
			{dictation.failure !== null && (
				<div
					data-dictation-failure=""
					className="flex items-center gap-2 px-2 [min-height:1.5rem]"
				>
					<CircleAlert
						aria-hidden="true"
						className="size-3.5 shrink-0 text-danger"
					/>
					<span className="min-w-0 flex-1 text-body-sm text-ink-muted">
						{dictation.failure}
					</span>
					<Button
						type="button"
						variant="link"
						size="sm"
						className="h-7 shrink-0 px-2 underline"
						onFocus={dictation.onActionFocus}
						onClick={dictation.retry}
					>
						{t("ui.common.actions.retry")}
					</Button>
				</div>
			)}
		</div>
	);
}

/** Both composers trade the idle controls for this strip, never the draft field. */
export function TeamBridgeRecordingStrip({
	dictation,
}: { dictation: Dictation }) {
	return dictation.isRecording || dictation.isPreparing ? (
		<>
			{/*
			 * THE STRIP: a reduced-motion-safe pulse mark, the state in words,
			 * the elapsed reading, the live speech waveform while recording,
			 * then the two doors. `aria-live` sits on the state label so
			 * preparing -> recording transitions are announced without
			 * re-reading every elapsed-time tick, and the strip is a `<div>`
			 * so the `aria-hidden` waveform canvas wrapper is valid HTML.
			 */}
			<div
				data-dictation-strip=""
				className="@container/dictstrip flex min-w-0 flex-1 items-center gap-2 overflow-hidden ps-1.5"
			>
				<RecordingPulseDot
					preparing={dictation.isPreparing}
					paused={dictation.isPaused}
				/>
				<span
					aria-live="polite"
					className={cn(
						"min-w-0 truncate font-medium text-meta-sm",
						dictation.isPreparing || dictation.isPaused
							? "text-ink-muted"
							: "text-accent",
					)}
				>
					{dictation.isPreparing
						? t("ui.chat.composer.starting_recording")
						: dictation.isPaused
							? t("ui.chat.composer_media.paused")
							: t("ui.chat.composer.placeholder.recording")}
				</span>
				{dictation.isRecording && (
					<>
						<RecordingElapsedReadout
							getElapsedMs={dictation.getElapsedMs}
							elapsedSeconds={dictation.elapsedSeconds}
							paused={dictation.isPaused}
						/>
						{dictation.silenceSkippedSecs >= 5 && (
							<span
								data-silence-skipped=""
								className="hidden min-w-0 truncate whitespace-nowrap text-meta-sm text-ink-dim @min-[280px]/dictstrip:inline"
							>
								{t("ui.chat.composer_media.silence_skipped", {
									duration: formatDuration(dictation.silenceSkippedSecs),
								})}
							</span>
						)}
						<div
							data-dictation-waveform=""
							aria-hidden="true"
							className="min-w-0 flex-1 overflow-hidden px-1"
						>
							<AudioRecordingWaveform
								isRecording={dictation.isRecording && !dictation.isPaused}
								stream={dictation.isPaused ? null : dictation.stream}
								className="block h-6 w-full text-accent"
								maxBarHeight={22}
								barPitch={5}
							/>
						</div>
					</>
				)}
			</div>
			{dictation.isRecording && (
				<Button
					variant="ghost"
					size="icon-sm"
					data-dictation-pause=""
					aria-pressed={dictation.isPaused}
					className="shrink-0 text-ink-muted hover:text-ink"
					aria-label={
						dictation.isPaused
							? t("ui.chat.composer.resume_recording")
							: t("ui.chat.composer.pause_recording")
					}
					title={
						dictation.isPaused
							? t("ui.chat.composer.resume_recording")
							: t("ui.chat.composer.pause_recording")
					}
					onFocus={dictation.onActionFocus}
					onClick={dictation.isPaused ? dictation.resume : dictation.pause}
				>
					{dictation.isPaused ? (
						<Play aria-hidden="true" />
					) : (
						<Pause aria-hidden="true" />
					)}
				</Button>
			)}
			{dictation.isRecording && (
				<Button
					variant="ghost"
					size="icon-sm"
					className="shrink-0 text-success hover:bg-success-wash hover:text-success"
					aria-label={t("ui.chat.composer.confirm_recording")}
					title={t("ui.chat.composer.confirm_recording_hint")}
					onFocus={dictation.onActionFocus}
					onClick={dictation.confirm}
				>
					<Check aria-hidden="true" />
				</Button>
			)}
			{/*
			 * CANCEL HAS NO `disabled`, deliberately: it is the microphone's own
			 * off switch, and a box that refuses input must still be able to end
			 * a take it already started.
			 */}
			<Button
				variant="ghost"
				size="icon-sm"
				className="shrink-0 text-danger hover:bg-danger-wash hover:text-danger"
				aria-label={t("ui.chat.composer.cancel_recording")}
				title={t("ui.chat.composer.cancel_recording_hint")}
				onFocus={dictation.onActionFocus}
				onClick={
					dictation.isRecording
						? dictation.cancel
						: () => dictation.stop("abort")
				}
			>
				<X aria-hidden="true" />
			</Button>
		</>
	) : (
		/*
		 * THE TAKE IS WITH THE TRANSCRIPTION SERVICE: one indeterminate
		 * element and the words, in the same row the strip vacated - so the
		 * bar does not move between recording and processing.
		 */
		<span
			data-dictation-transcribing=""
			aria-live="polite"
			className="flex min-w-0 flex-1 items-center gap-2 ps-1.5"
		>
			<Spinner size="sm" />
			<span className="truncate font-medium text-body-sm text-ink-muted">
				{t("ui.chat.composer.processing_audio")}
			</span>
		</span>
	);
}

export function TeamBridgeMicrophone({
	dictation,
	recordingProbe,
	blocked,
}: {
	dictation: Dictation;
	recordingProbe?: TeamBridgeRecordingProbe;
	blocked: boolean;
}) {
	const { canUseRadientSpeech, speechBlock } = recordingProbe ?? {
		canUseRadientSpeech: false,
		speechBlock: "could-not-check" as const,
	};
	const canEnableRecordingFeature = canUseRadientSpeech;
	const recordingUnavailableReason = speechUnavailableReason(
		"recording",
		speechBlock,
	);
	/*
	 * THE MICROPHONE'S TOOLTIP TEACHES BOTH DOORS, from the same two sources the
	 * shared composer reads: the registry's start-recording chord and the
	 * push-to-talk binding `resolvePushToTalkBinding` resolves. `null` from the
	 * chord hook means this window has no chord door (a shadowed binding), which
	 * is the arm that says only what the control does.
	 */
	const shortcutLabel = useRecordingShortcutLabel(rendererPlatform());
	const pttBinding = resolvePushToTalkBinding();
	// Either door cleared means the plain arm: never "or hold " with an empty part.
	const recordingHint = recordingHintParts(
		shortcutLabel,
		pttBinding?.label ?? null,
	);
	const recordingTitle = !canEnableRecordingFeature
		? recordingUnavailableReason
		: recordingHint === null
			? t("ui.chat.composer.start_recording")
			: t("ui.chat.composer.start_recording_hint", {
					shortcut: isolateLtr(recordingHint.shortcut),
					pushToTalk: recordingHint.pushToTalk,
				});

	return (
		<Button
			variant="ghost"
			size="icon-sm"
			className="shrink-0 text-ink-dim"
			aria-label={t("ui.chat.composer.start_recording")}
			aria-busy={dictation.isPreparing || undefined}
			title={recordingTitle}
			disabled={blocked || dictation.micBusy || !canEnableRecordingFeature}
			/*
			 * HELD, IT RECORDS; RELEASED, IT TRANSCRIBES - and a TAP leaves the take
			 * running so the strip's Confirm is the door (operator: "a hold-to-talk
			 * button ... that records while held and transcribes on release").
			 *
			 * The two flows cannot share one `click`: a click arrives AFTER the
			 * pointerup that confirmed a hold, so it would start a fresh take on
			 * every release. `pointerdown` starts, `pointerup` confirms when the
			 * press outlived the take's own floor, and the click handler is left
			 * to the KEYBOARD's activation only (`detail === 0`), which is how a
			 * reader who never touched a pointer gets the same control.
			 */
			onFocus={dictation.onActionFocus}
			onPointerDown={dictation.onMicPress}
			onClick={(event) => {
				if (event.detail === 0) void dictation.start();
			}}
		>
			<Mic aria-hidden="true" />
		</Button>
	);
}
