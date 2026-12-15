import { useVoiceCapability } from "@features/voice/use-voice-status";
import { useVoiceStore } from "@features/voice/voice-store";
import { Spinner } from "@shared/components/common/spinner";
import { Button } from "@shared/components/ui/button";
import { useRadientCredentialProbe } from "@shared/hooks/use-credentials";
import { useDraftDictation } from "@shared/hooks/use-draft-dictation";
import { t } from "@shared/i18n";
import { speechUnavailableReason } from "@shared/lib/speech-gate";
import { Check, Mic, X } from "lucide-react";
import {
	type KeyboardEvent,
	type RefObject,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { AudioRecordingIndicator } from "../audio-recording-indicator";
import { WaveformAnimation } from "../waveform-animation";

/**
 * A take belongs to one field, but Enter and Send commit the entire form.
 * Claim the keys before a textarea, another question or the stepper can act.
 * Never install a window listener: the chat composer keeps its own shortcuts.
 */
export function useAskDictationScope() {
	const [active, setActive] = useState<{
		confirm: () => void;
		cancel: () => void;
	} | null>(null);
	const onKeyDownCapture = (event: KeyboardEvent<HTMLElement>) => {
		if (!active || (event.key !== "Enter" && event.key !== "Escape")) return;
		event.stopPropagation();
		if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
			return;
		event.preventDefault();
		if (event.repeat) return;
		if (
			event.key === "Escape" ||
			(event.target as HTMLElement).closest("[data-ask-recording-cancel]")
		) {
			active.cancel();
		} else {
			// A no-op while preparing or transcribing, never an answer.
			active.confirm();
		}
	};
	return { busy: active !== null, setActive, onKeyDownCapture };
}

export type AskDictationScope = ReturnType<typeof useAskDictationScope>;

export function AskDictation({
	scope: { busy, setActive },
	fieldRef,
	disabled,
	onTranscript,
}: {
	scope: AskDictationScope;
	fieldRef: RefObject<HTMLTextAreaElement>;
	disabled: boolean;
	onTranscript: (text: string) => void;
}) {
	const id = useId();
	const { canUseRadientSpeech, speechBlock } = useRadientCredentialProbe();
	// As in MessageInput, a paused session has released the microphone.
	const voiceCapable = useVoiceCapability();
	const voiceActive = useVoiceStore(
		(s) => Boolean(s.active?.session_id) && !s.rig?.paused,
	);
	const voiceBlocked = voiceCapable && voiceActive;
	const canRecord = !disabled && canUseRadientSpeech && !voiceBlocked;
	const {
		start,
		isPreparing,
		isRecording,
		isTranscribing,
		stream,
		cancel,
		confirm,
		failure,
		retry,
	} = useDraftDictation({
		id,
		canRecord,
		onTranscript,
	});
	const working = isPreparing || isRecording || isTranscribing;
	const controls = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		if (!canRecord) cancel();
	}, [canRecord, cancel]);
	useLayoutEffect(() => {
		if (!working) return;
		// Keyboard activation can move focus to an action that unmounts.
		// Return it to this field before the control disappears.
		const withFocus = (action: () => void) => () => {
			fieldRef.current?.focus();
			action();
		};
		setActive({ confirm: withFocus(confirm), cancel: withFocus(cancel) });
		return () => setActive(null);
	}, [working, confirm, cancel, setActive, fieldRef]);
	useLayoutEffect(() => {
		// The stepper has a short, scrolling body. Reveal the new lane, not
		// just the textarea that was already in view before the mic press.
		if (working) controls.current?.scrollIntoView?.({ block: "nearest" });
	}, [working]);

	const title = !canUseRadientSpeech
		? speechUnavailableReason("recording", speechBlock)
		: voiceBlocked
			? t("ui.chat.voice.dictation_off_voice")
			: t("ui.chat.composer.start_recording");
	if (!working) {
		return (
			<>
				<span className="absolute end-1.5 top-2.5" title={title}>
					<Button
						type="button"
						variant="ghost"
						size="icon"
						data-ask-recording-start=""
						aria-label={t("ui.chat.composer.start_recording")}
						disabled={!canRecord || busy}
						onClick={() => {
							fieldRef.current?.focus();
							void start();
						}}
					>
						<Mic aria-hidden="true" />
					</Button>
				</span>
				{failure && (
					<output className="flex flex-wrap items-center gap-1 text-body-sm text-ink-muted">
						{failure}
						<Button
							type="button"
							variant="link"
							size="sm"
							disabled={!canRecord || busy}
							onClick={() => {
								fieldRef.current?.focus();
								retry();
							}}
						>
							{t("ui.common.actions.retry")}
						</Button>
					</output>
				)}
			</>
		);
	}

	return (
		<div
			ref={controls}
			data-ask-dictation=""
			className="flex min-w-0 flex-col gap-1"
		>
			{isTranscribing ? (
				<output className="flex items-center gap-2 px-2 text-body-sm text-ink-muted">
					{t("ui.chat.composer.processing_audio")}
					<WaveformAnimation />
				</output>
			) : (
				<AudioRecordingIndicator
					wrapHints
					isRecording={isRecording}
					stream={stream}
					preparingLabel={
						isPreparing ? t("ui.chat.composer.starting_recording") : null
					}
				/>
			)}
			<div className="flex items-center justify-end gap-1">
				{isPreparing && <Spinner size="sm" />}
				{isRecording && (
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						className="text-success hover:bg-success-wash hover:text-success"
						aria-label={t("ui.chat.composer.confirm_recording")}
						title={t("ui.chat.composer.confirm_recording_hint")}
						onClick={() => {
							fieldRef.current?.focus();
							confirm();
						}}
					>
						<Check aria-hidden="true" />
					</Button>
				)}
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					data-ask-recording-cancel=""
					aria-label={t("ui.chat.composer.cancel_recording")}
					title={t("ui.chat.composer.cancel_recording_hint")}
					onClick={() => {
						fieldRef.current?.focus();
						cancel();
					}}
				>
					<X aria-hidden="true" />
				</Button>
			</div>
		</div>
	);
}
