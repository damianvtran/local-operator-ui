import { TranscriptionApi } from "@shared/api/local-operator/transcription-api";
import {
	isTransientTranscriptionFailure,
	transcriptionFailureMessage,
	transcriptionFailureRowMessage,
} from "@shared/api/local-operator/transcription-failure";
import { apiConfig } from "@shared/config/api-config";
import {
	getVoiceLockConfig,
	hasHydratedVoiceLockConfig,
	refreshPushToTalkBinding,
	setDictationActive,
} from "@shared/hooks/use-speech-to-text-manager";
import { t } from "@shared/i18n";
import {
	VOICE_LOCK_AUDIO_CONSTRAINTS,
	type VoiceLockNotice,
	evaluateTranscriptionVoiceLock,
	waitForWarningPaint,
} from "@shared/lib/voice-lock-dictation";
import {
	showErrorToast,
	showInfoToast,
	showWarningToast,
} from "@shared/utils/toast-manager";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";

/**
 * A take belongs to a single mounted draft. Hosts supply only a draft writer:
 * neither the chat composer's send intent nor any global key binding belongs
 * here. Team Bridge registers its hold separately; ask fields are click-only.
 *
 * THE ATTEMPT IS ITS OWN IDENTITY, and that is the one non-obvious rule here.
 * A push-to-talk release can land while `getUserMedia` is still resolving. If
 * the release only marked a flag, a resolving stream could start a recorder
 * nobody can end - a live microphone with no control on screen. So a release
 * ABANDONS the attempt (the ref goes null) and the resolving arm discards a
 * stream whose attempt is no longer the ref's.
 */

/**
 * The minimum take, in milliseconds: below it the capture is the tail of a
 * press that was never speech (a modifier tap, a hold released before the
 * recorder came up). Discarded AFTER the fact rather than by delaying every
 * real recording behind a hold timer.
 */
export const MIN_DICTATION_CLIP_MS = 250;

export type DraftDictation = {
	/** The recorder is running: the strip is up and the field takes no keys. */
	isRecording: boolean;
	/** The microphone is still being acquired: said out loud, never silent. */
	isPreparing: boolean;
	/** A take is in flight to the transcription service. */
	isTranscribing: boolean;
	/**
	 * The take outlived a failure that time can fix, so the bytes are offered
	 * back; `null` when there is nothing to offer.
	 */
	failure: string | null;
	/**
	 * The active microphone stream, lent read-only to the live waveform while
	 * recording. `useDraftDictation` remains the sole owner of track stops;
	 * `null` outside an active recording.
	 */
	stream: MediaStream | null;
	/**
	 * Persistent Voice Lock notice for this attended draft (for example the
	 * degraded-passthrough unfiltered warning that must paint before text lands).
	 */
	voiceLockNotice: VoiceLockNotice | null;
	/** Dismiss the current Voice Lock notice. */
	dismissVoiceLockNotice: () => void;
	/** Begin a take (the mic's press, or the push-to-talk hold's start). */
	start: () => Promise<void>;
	/** The hold contract's release (`release` keeps the take, `abort` drops it). */
	stop: (reason?: "release" | "abort") => void;
	/** End the take and transcribe it. */
	confirm: () => void;
	/** Discard this attempt without losing an earlier failed take. */
	cancel: () => void;
	/** The draft is no longer available: also forget any retry offer. */
	reset: () => void;
	/** Send the retained take again. */
	retry: () => void;
};

export function useDraftDictation(args: {
	/** Unique to this mounted control, even across simultaneous ask surfaces. */
	id: string;
	/** The composer accepts input, and the account can transcribe at all. */
	canRecord: boolean;
	/** Synchronously reserve a shared mic until its tracks stop, or refuse. */
	claimMicrophone?: () => (() => void) | null;
	/** Where a finished transcript goes: the host's own draft writer. */
	onTranscript: (text: string) => void;
}): DraftDictation {
	const { id, canRecord, claimMicrophone, onTranscript } = args;
	const [isPreparing, setIsPreparing] = useState(false);
	const [isRecording, setIsRecording] = useState(false);
	const [isTranscribing, setIsTranscribing] = useState(false);
	const [failure, setFailure] = useState<string | null>(null);
	const [voiceLockNotice, setVoiceLockNotice] =
		useState<VoiceLockNotice | null>(null);
	const [stream, setStream] = useState<MediaStream | null>(null);
	const dismissVoiceLockNotice = useCallback(() => {
		setVoiceLockNotice(null);
	}, []);

	// Hydrate Voice Lock settings on cold start even on surfaces like AskDictation
	// that never mount `useSpeechToTextManager` or Settings -> Speech (M3).
	useEffect(() => {
		if (!hasHydratedVoiceLockConfig()) {
			void refreshPushToTalkBinding();
		}
	}, []);

	/*
	 * THE TAKE IN FLIGHT: the attempt (which may exist before a recorder does),
	 * the recorder that attempt produced, its chunks, and the retained bytes a
	 * failed transcription may offer back.
	 */
	type Attempt = { startedAt: number | null; release?: () => void };
	const attempt = useRef<Attempt | null>(null);
	const endAttempt = useCallback(() => {
		attempt.current?.release?.();
		attempt.current = null;
	}, []);
	const recorder = useRef<MediaRecorder | null>(null);
	const retained = useRef<Blob | null>(null);
	/*
	 * THE BURST BELONGS TO THIS COMPOSER: a second transcription supersedes the
	 * first, and an unmount aborts rather than applying words to a box nobody is
	 * looking at.
	 */
	const burst = useRef<AbortController | null>(null);

	/*
	 * The callback rides a ref so an inline host closure cannot re-create the
	 * transcription path (and re-fire a retained take) on every render.
	 */
	const onTranscriptRef = useRef(onTranscript);
	const canRecordRef = useRef(canRecord);
	useLayoutEffect(() => {
		onTranscriptRef.current = onTranscript;
		canRecordRef.current = canRecord;
	});

	const transcribe = useCallback(async (blob: Blob) => {
		burst.current?.abort();
		const controller = new AbortController();
		burst.current = controller;
		// Only starting a transcription replaces the last failed take. A
		// cancelled or too-short recording never reaches this boundary.
		retained.current = null;
		setFailure(null);
		setVoiceLockNotice(null);
		try {
			setIsTranscribing(true);
			const response = await TranscriptionApi.createTranscriptionWithRetry(
				apiConfig.baseUrl,
				{
					composer: true,
					file: new File([blob], "recording.webm", { type: "audio/webm" }),
				},
				{
					signal: controller.signal,
					/*
					 * The retry is written down where support looks: "the hop was
					 * tried three times" is the fact that separates a transient fault
					 * from a refusal when both wear the same sentence on screen.
					 */
					onRetry: ({ attempt: n, total, delayMs, error }) => {
						console.warn(
							`Transcription attempt ${n}/${total} failed with a transient upstream fault; retrying in ${delayMs} ms.`,
							error,
						);
					},
				},
			);
			// A transport can finish even after a switch or Escape aborted this take.
			if (controller.signal.aborted) return;
			if (!hasHydratedVoiceLockConfig()) {
				await refreshPushToTalkBinding();
				if (controller.signal.aborted) return;
			}
			const verdict = evaluateTranscriptionVoiceLock(
				response.result,
				getVoiceLockConfig(),
				"attended_composer",
			);
			if (verdict.kind === "reject") {
				setVoiceLockNotice(null);
				showErrorToast(verdict.message);
			} else if (verdict.kind === "insert") {
				if (verdict.degradedWarning !== null) {
					// Paint the persistent warning banner FIRST on frame N before
					// committing unfiltered text on frame N+1 if still attended (D3).
					setVoiceLockNotice({
						kind: "warning",
						message: verdict.degradedWarning,
					});
					showWarningToast(verdict.degradedWarning);
					setIsTranscribing(false);
					const painted = await waitForWarningPaint(controller.signal);
					if (!painted || controller.signal.aborted || !canRecordRef.current) {
						return;
					}
					onTranscriptRef.current(verdict.text);
					return;
				}
				if (verdict.hint !== null) {
					setVoiceLockNotice({ kind: "info", message: verdict.hint });
					showInfoToast(verdict.hint);
				} else {
					setVoiceLockNotice(null);
				}
				onTranscriptRef.current(verdict.text);
			} else {
				/*
				 * A SUCCESSFUL, EMPTY TRANSCRIPT (including Voice Lock
				 * `no_target_speech` / `insufficient_audio`) IS SAID OUT LOUD as a
				 * quiet info hint, never an error.
				 */
				setVoiceLockNotice(null);
				showInfoToast(verdict.hint);
			}
		} catch (error) {
			// An aborted burst is not a failure to report: the surface that owned
			// it is gone, or a newer take replaced it.
			if (controller.signal.aborted) return;
			console.error("Error transcribing audio:", error);
			/*
			 * THE TAKE STAYS WHEN TIME COULD FIX IT: a transient upstream fault is
			 * the class where sending the same bytes again is an action a person
			 * can take, so the row offers it. A refusal keeps the old behaviour -
			 * re-sending a decision cannot change it.
			 */
			if (isTransientTranscriptionFailure(error)) {
				retained.current = blob;
				setFailure(transcriptionFailureRowMessage(error));
			} else {
				showErrorToast(transcriptionFailureMessage(error));
			}
		} finally {
			if (burst.current === controller) {
				burst.current = null;
				setIsTranscribing(false);
			}
		}
	}, []);

	// stop() queues a final dataavailable and stop event. A change of question
	// in that gap must release the track *and* invalidate the queued callback.
	const discard = useCallback(() => {
		const live = recorder.current;
		recorder.current = null;
		if (live) {
			live.onstop = null;
			if (live.state !== "inactive") live.stop();
			for (const track of live.stream?.getTracks() ?? []) track.stop();
		}
		endAttempt();
		burst.current?.abort();
		burst.current = null;
	}, [endAttempt]);
	useLayoutEffect(
		() => () => {
			discard();
			retained.current = null;
		},
		[discard],
	);

	const cancel = useCallback(() => {
		discard();
		setIsPreparing(false);
		setIsRecording(false);
		setStream(null);
		setIsTranscribing(false);
	}, [discard]);

	const reset = useCallback(() => {
		cancel();
		retained.current = null;
		setFailure(null);
		setVoiceLockNotice(null);
	}, [cancel]);
	useLayoutEffect(() => {
		if (!canRecord) reset();
	}, [canRecord, reset]);

	const settle = useCallback(
		(reason: "release" | "abort") => {
			const live = recorder.current;
			const startedAt = attempt.current?.startedAt;
			if (!live || live.state === "inactive" || startedAt == null) return;
			if (
				reason === "abort" ||
				performance.now() - startedAt < MIN_DICTATION_CLIP_MS
			) {
				cancel();
				return;
			}
			// Keep the mic reserved until onstop actually releases the tracks.
			// Own Enter continuously through the asynchronous stop → request handoff.
			setIsTranscribing(true);
			setIsRecording(false);
			setStream(null);
			live.stop();
		},
		[cancel],
	);

	const stop = useCallback(
		(reason: "release" | "abort" = "release") => {
			const live = attempt.current;
			if (!live) return;
			if (live.startedAt === null) {
				/*
				 * THE RELEASE INSIDE THE ACQUISITION ABANDONS THE ATTEMPT: nulling
				 * the ref is what makes the resolving arm discard its stream, and
				 * the acknowledgment ends now rather than when the promise lands -
				 * a cancel that leaves the ring up for another 800 ms reads as a
				 * key that did not work.
				 */
				endAttempt();
				setIsPreparing(false);
				setStream(null);
				return;
			}
			settle(reason);
		},
		[endAttempt, settle],
	);

	const start = useCallback(async () => {
		/*
		 * The button's own gate, the hold contract's, and the manager's: this
		 * callback is reachable without any control's `disabled` being consulted.
		 */
		if (!canRecord || attempt.current || recorder.current || isTranscribing)
			return;
		if (!navigator?.mediaDevices?.getUserMedia) {
			console.error("This runtime exposes no MediaRecorder");
			/* Not "your browser": this is a desktop app, and the person reading
			   this did not choose a browser and cannot change it. */
			showErrorToast(
				t("ui.canvas.inline_edit.dictation_is_not_available_on_this_device"),
			);
			return;
		}
		const release = claimMicrophone?.();
		if (release === null) return;
		const mine: Attempt = { startedAt: null, release };
		attempt.current = mine;
		/*
		 * THE PRESS'S OWN FRAME: set before the first `await`, so the
		 * acknowledgment is committed in the click's own frame. The acquisition
		 * stays as long as it is (830 ms to over 2.6 s cold) but is no longer
		 * silent.
		 */
		setIsPreparing(true);
		let granted: MediaStream | undefined;
		try {
			const mediaStream = await navigator.mediaDevices.getUserMedia({
				audio: VOICE_LOCK_AUDIO_CONSTRAINTS,
			});
			/*
			 * THE STREAM BELONGS TO THE PRESS THAT ASKED FOR IT. An identity
			 * check rather than a flag: a released attempt nulls the ref, and a
			 * stream nothing owns is stopped here - an orphan recorder is a live
			 * microphone nothing can end.
			 */
			if (attempt.current !== mine) {
				for (const track of mediaStream.getTracks()) track.stop();
				return;
			}
			granted = mediaStream;
			const live = new MediaRecorder(mediaStream);
			recorder.current = live;
			const chunks: Blob[] = [];
			live.ondataavailable = (event) => {
				if (event.data.size > 0) chunks.push(event.data);
			};
			live.onstop = () => {
				if (recorder.current !== live) return;
				recorder.current = null;
				const take = new Blob(chunks, { type: "audio/webm" });
				for (const track of mediaStream.getTracks()) track.stop();
				endAttempt();
				// The device itself may have ended the recording.
				setIsRecording(false);
				setStream(null);
				void transcribe(take);
			};
			live.start();
			mine.startedAt = performance.now();
			// One commit: the acknowledgment is replaced by the recording state and
			// its borrowed stream arrives in the same render, never a frame apart.
			setIsPreparing(false);
			setIsRecording(true);
			setStream(mediaStream);
		} catch (error) {
			// Construction or start() can fail AFTER permission was granted.
			for (const track of granted?.getTracks() ?? []) track.stop();
			/*
			 * THE SAME OWNERSHIP GUARD AS THE RESOLVE ARM: a refusal belongs to
			 * the press that asked for it, so an abandoned attempt's rejection
			 * must not clear the ref its SUCCESSOR put there.
			 */
			if (attempt.current !== mine) return;
			recorder.current = null;
			endAttempt();
			setIsPreparing(false);
			setStream(null);
			console.error("Error accessing microphone:", error);
			showErrorToast(
				t(
					"ui.canvas.inline_edit.error_accessing_microphone_please_ensure_microphone_permissions_are_gran",
				),
			);
		}
	}, [canRecord, claimMicrophone, endAttempt, isTranscribing, transcribe]);

	const confirm = useCallback(() => {
		if (!isRecording) return;
		settle("release");
	}, [isRecording, settle]);

	const retry = useCallback(() => {
		const take = retained.current;
		if (!canRecord || !take || attempt.current || isTranscribing) return;
		void transcribe(take);
	}, [canRecord, isTranscribing, transcribe]);

	/*
	 * THE PRESENCE COVERS THE PRESS, NOT THE TAKE, and it is keyed by this
	 * composer so the page's Escape ladder can tell a live dictation from a live
	 * turn.
	 */
	useEffect(() => {
		setDictationActive(id, isRecording || isPreparing);
		return () => setDictationActive(id, false);
	}, [id, isRecording, isPreparing]);

	return {
		isRecording,
		isPreparing,
		isTranscribing,
		failure: isPreparing || isRecording || isTranscribing ? null : failure,
		voiceLockNotice,
		dismissVoiceLockNotice,
		stream,
		start,
		stop,
		confirm,
		cancel,
		reset,
		retry,
	};
}
