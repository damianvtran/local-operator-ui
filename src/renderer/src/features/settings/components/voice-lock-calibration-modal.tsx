import {
	VoiceProfileApi,
	VoiceProfileRequestError,
} from "@shared/api/local-operator/speech-api";
import type {
	VoiceLockSensitivity,
	VoiceProfile,
	VoiceProfileConsent,
} from "@shared/api/local-operator/types";
import { Spinner } from "@shared/components/common/spinner";
import {
	Alert,
	Button,
	Checkbox,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
} from "@shared/components/ui";
import { Disclosure } from "@shared/components/ui/disclosure";
import { formatNumber, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { voiceLockFailureMessage } from "@shared/lib/voice-lock-dictation";
import {
	GUIDED_TARGET_VOICED_MS,
	type GuidedVoiceCaptureHandle,
	type LocalClipQualityResult,
	type RecordedVoiceClip,
	type VoiceCaptureStep,
	isVoiceClipCancelledError,
	startGuidedVoiceCapture,
} from "@shared/lib/voice-lock-recorder";
import { AudioLines, Check, MicOff, TriangleAlert } from "lucide-react";
import {
	type FC,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import {
	VoiceLockWaveform,
	type VoiceLockWaveformState,
} from "./voice-lock-waveform";

const DEFAULT_STEP_ADVANCE_DELAY_MS = 700;
const DEFAULT_RETRY_REARM_DELAY_MS = 900;
const LISTENING_MANUAL_FINISH_DELAY_MS = 1500;

const KNOWN_ENROLLMENT_CODES: ReadonlySet<string> = new Set([
	"enrollment_too_short",
	"enrollment_low_snr",
	"enrollment_clipped",
	"enrollment_multi_speaker_detected",
	"enrollment_too_long",
	"enrollment_audio_invalid",
	"consent_version_stale",
	"personal_auth_required",
]);

const AUDIO_RETRY_SERVER_CODES: ReadonlySet<string> = new Set([
	"enrollment_too_short",
	"enrollment_low_snr",
	"enrollment_clipped",
	"enrollment_multi_speaker_detected",
	"enrollment_too_long",
	"enrollment_audio_invalid",
]);

const ENROLLMENT_CODE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
	["enrollment_too_short", /\benrollment_too_short\b/i],
	["enrollment_low_snr", /\benrollment_low_snr\b/i],
	["enrollment_clipped", /\benrollment_clipped\b/i],
	[
		"enrollment_multi_speaker_detected",
		/\benrollment_multi_speaker_detected\b/i,
	],
	["enrollment_too_long", /\benrollment_too_long\b/i],
	["enrollment_audio_invalid", /\benrollment_audio_invalid\b/i],
	["consent_version_stale", /\bconsent_version_stale\b/i],
	["personal_auth_required", /\bpersonal_auth_required\b/i],
];

/** Map an enrollment/sample rejection to a known Voice Lock error code token. */
export function resolveEnrollmentErrorCode(error: unknown): string {
	if (
		error instanceof VoiceProfileRequestError &&
		error.refusalCode &&
		KNOWN_ENROLLMENT_CODES.has(error.refusalCode)
	) {
		return error.refusalCode;
	}
	const message = error instanceof Error ? error.message : "";
	for (const [code, pattern] of ENROLLMENT_CODE_PATTERNS) {
		if (pattern.test(message)) return code;
	}
	return "unknown";
}

function formatSeconds(ms: number): string {
	return formatNumber(ms / 1000, {
		minimumFractionDigits: 1,
		maximumFractionDigits: 1,
	});
}

function isMicrophoneAccessError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return (
		error.name === "NotAllowedError" ||
		error.name === "PermissionDeniedError" ||
		error.name === "NotFoundError" ||
		error.name === "DevicesNotFoundError" ||
		error.name === "NotReadableError" ||
		error.name === "TrackStartError" ||
		error.name === "OverconstrainedError" ||
		error.message.includes("Microphone recording is not available")
	);
}

export type WalkthroughStage =
	| "consent"
	| "step1"
	| "step2"
	| "sample"
	| "mic_error"
	| "saving"
	| "done";

export type CaptureSubState =
	| "listening"
	| "speaking"
	| "checking"
	| "retry"
	| "step_complete"
	| "paused";

export type VoiceLockCalibrationSuccessInfo = {
	radientProviderSelected?: boolean;
};

/**
 * Deterministic visual preview override used strictly by Storybook stories to
 * render each walkthrough stage without triggering live `getUserMedia`.
 */
export type VoiceLockModalStoryPreview = {
	stage: WalkthroughStage;
	captureState?: CaptureSubState;
	consent?: VoiceProfileConsent;
	consentAccepted?: boolean;
	termsOpen?: boolean;
	voicedMs?: number;
	waveformLevel?: number;
	clipping?: boolean;
	lowSignal?: boolean;
	retryCoaching?: string | null;
	retryErrorCode?: string | null;
	otherClipSavedNotice?: boolean;
	radientProviderSelected?: boolean;
	showSpinnerImmediate?: boolean;
};

export type VoiceLockCalibrationModalProps = {
	open: boolean;
	mode: "enroll" | "add-sample";
	profileId?: string;
	defaultSensitivity: VoiceLockSensitivity;
	onOpenChange: (open: boolean) => void;
	onSuccess: (
		profile: VoiceProfile,
		meta: { mode: "enroll" | "add-sample" },
	) => unknown;
	onConsentLoaded?: (consent: VoiceProfileConsent) => void;
	/** Optional timing overrides (ms) for deterministic unit tests; defaults match product spec. */
	stepAdvanceDelayMs?: number;
	retryRearmDelayMs?: number;
	/** Storybook-only static state preview; never passed in production. */
	storyPreview?: VoiceLockModalStoryPreview;
};

function stepKeyForStage(stage: WalkthroughStage): VoiceCaptureStep {
	if (stage === "step2") return "quiet";
	if (stage === "sample") return "sample";
	return "normal";
}

function fileBaseNameForStage(stage: WalkthroughStage): string {
	if (stage === "step2") return "voice-lock-quiet";
	if (stage === "sample") return "voice-lock-sample";
	return "voice-lock-normal";
}

function waveformStateForCapture(
	captureState: CaptureSubState,
): VoiceLockWaveformState {
	if (captureState === "speaking") return "speaking";
	if (captureState === "listening") return "listening";
	if (captureState === "retry") return "retry";
	if (captureState === "paused") return "paused";
	return "idle";
}

/**
 * Guided Voice Lock calibration walkthrough dialog (RFC §5.2, §6.3, §10.2).
 *
 * Biometric consent invariant (RFC §5.2 / B4):
 * - In `mode="enroll"`, fetches live server disclosure terms from
 *   `GET /v1/stt/voice-profiles/consent`, displays `disclosure.summary` verbatim
 *   plus all 5 remaining verbatim server clauses inside `<Disclosure>`, requires
 *   explicit opt-in bound to `consent.consent_version`, and NEVER calls
 *   `getUserMedia` until after explicit consent AND clicking the start CTA.
 * - Guides the speaker through live waveform-backed speech detection for Step 1
 *   (normal voice) and Step 2 (quieter voice), automatically advancing on clean
 *   capture or offering calm inline quality coaching when a retry is needed.
 */
export const VoiceLockCalibrationModal: FC<VoiceLockCalibrationModalProps> = ({
	open,
	mode,
	profileId,
	defaultSensitivity,
	onOpenChange,
	onSuccess,
	onConsentLoaded,
	stepAdvanceDelayMs = DEFAULT_STEP_ADVANCE_DELAY_MS,
	retryRearmDelayMs = DEFAULT_RETRY_REARM_DELAY_MS,
	storyPreview,
}) => {
	useI18nLocale();
	const consentCheckboxId = useId();
	const mountedRef = useRef(true);
	const sessionIdRef = useRef(0);
	const attemptIdRef = useRef(0);
	const consentRequestIdRef = useRef(0);
	const captureHandleRef = useRef<GuidedVoiceCaptureHandle | null>(null);
	const captureAbortRef = useRef<AbortController | null>(null);
	const phaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const manualFinishTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
		null,
	);
	const stageHeadingRef = useRef<HTMLHeadingElement | null>(null);
	const doneButtonRef = useRef<HTMLButtonElement | null>(null);
	const onConsentLoadedRef = useRef(onConsentLoaded);
	onConsentLoadedRef.current = onConsentLoaded;
	const onSuccessRef = useRef(onSuccess);
	onSuccessRef.current = onSuccess;

	const initialStage: WalkthroughStage =
		storyPreview?.stage ?? (mode === "add-sample" ? "sample" : "consent");

	const [stage, setStage] = useState<WalkthroughStage>(initialStage);
	const [previousSpeakingStage, setPreviousSpeakingStage] = useState<
		"step1" | "step2" | "sample"
	>(mode === "add-sample" ? "sample" : "step1");
	const [captureState, setCaptureState] = useState<CaptureSubState>(
		storyPreview?.captureState ?? "listening",
	);
	const [consent, setConsent] = useState<VoiceProfileConsent | null>(
		storyPreview?.consent ?? null,
	);
	const [consentLoading, setConsentLoading] = useState(false);
	const [consentAccepted, setConsentAccepted] = useState(
		storyPreview?.consentAccepted ?? false,
	);
	const [termsOpen, setTermsOpen] = useState(storyPreview?.termsOpen ?? false);

	const [step1Clip, setStep1Clip] = useState<RecordedVoiceClip | null>(null);
	const [step2Clip, setStep2Clip] = useState<RecordedVoiceClip | null>(null);
	const [sampleClip, setSampleClip] = useState<RecordedVoiceClip | null>(null);
	// Refs mirror clips so async capture callbacks always read the freshest pair
	// without stale closures when jumping back on server `sample_index` rejection.
	const step1ClipRef = useRef<RecordedVoiceClip | null>(null);
	const step2ClipRef = useRef<RecordedVoiceClip | null>(null);
	const sampleClipRef = useRef<RecordedVoiceClip | null>(null);
	const consentRef = useRef<VoiceProfileConsent | null>(
		storyPreview?.consent ?? null,
	);
	consentRef.current = consent;

	const [activeStream, setActiveStream] = useState<MediaStream | null>(null);
	const [activeAnalyser, setActiveAnalyser] = useState<AnalyserNode | null>(
		null,
	);
	const [voicedMs, setVoicedMs] = useState(storyPreview?.voicedMs ?? 0);
	const [captureElapsedMs, setCaptureElapsedMs] = useState(0);
	const [listeningManualFinishReady, setListeningManualFinishReady] =
		useState(false);
	const [captureLowSignal, setCaptureLowSignal] = useState(
		storyPreview?.lowSignal ?? false,
	);
	const [captureClipping, setCaptureClipping] = useState(
		storyPreview?.clipping ?? false,
	);
	const [idleNudge, setIdleNudge] = useState(false);

	const [errorCode, setErrorCode] = useState<string | null>(null);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [retryCoaching, setRetryCoaching] = useState<string | null>(
		storyPreview?.retryCoaching ?? null,
	);
	const [retryErrorCode, setRetryErrorCode] = useState<string | null>(
		storyPreview?.retryErrorCode ?? null,
	);
	const [otherClipSavedNotice, setOtherClipSavedNotice] = useState(
		storyPreview?.otherClipSavedNotice ?? false,
	);
	const [canRetrySubmit, setCanRetrySubmit] = useState(false);
	const [micErrorDetail, setMicErrorDetail] = useState<string | null>(null);
	const [showSavingSpinner, setShowSavingSpinner] = useState(
		storyPreview?.showSpinnerImmediate ?? true,
	);
	const [radientProviderSelected, setRadientProviderSelected] = useState(
		storyPreview?.radientProviderSelected ?? false,
	);

	const clearPhaseTimer = useCallback(() => {
		if (phaseTimerRef.current !== null) {
			clearTimeout(phaseTimerRef.current);
			phaseTimerRef.current = null;
		}
	}, []);

	const clearManualFinishTimer = useCallback(() => {
		if (manualFinishTimerRef.current !== null) {
			clearTimeout(manualFinishTimerRef.current);
			manualFinishTimerRef.current = null;
		}
	}, []);

	const cancelActiveCapture = useCallback(() => {
		attemptIdRef.current += 1;
		clearPhaseTimer();
		clearManualFinishTimer();
		const pendingAbort = captureAbortRef.current;
		captureAbortRef.current = null;
		pendingAbort?.abort();
		const active = captureHandleRef.current;
		captureHandleRef.current = null;
		active?.cancel();
		if (mountedRef.current) {
			setActiveStream(null);
			setActiveAnalyser(null);
			setCaptureElapsedMs(0);
			setListeningManualFinishReady(false);
			setCaptureLowSignal(false);
			setCaptureClipping(false);
			setIdleNudge(false);
		}
	}, [clearManualFinishTimer, clearPhaseTimer]);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			sessionIdRef.current += 1;
			attemptIdRef.current += 1;
			consentRequestIdRef.current += 1;
			clearPhaseTimer();
			clearManualFinishTimer();
			captureAbortRef.current?.abort();
			captureAbortRef.current = null;
			const active = captureHandleRef.current;
			captureHandleRef.current = null;
			active?.cancel();
		};
	}, [clearManualFinishTimer, clearPhaseTimer]);

	const formatEnrollmentError = useCallback((error: unknown, code: string) => {
		if (code !== "unknown") {
			return t("ui.settings.speech.voice_lock.enrollment_error", { code });
		}
		return (
			voiceLockFailureMessage(error) ??
			(error instanceof Error && error.message
				? error.message
				: t("ui.settings.speech.voice_lock.enrollment_error", {
						code: "unknown",
					}))
		);
	}, []);

	const loadConsent = useCallback(
		async (options?: { preserveError?: boolean }) => {
			const requestId = ++consentRequestIdRef.current;
			setConsentLoading(true);
			if (!options?.preserveError) {
				setErrorCode(null);
				setErrorMessage(null);
			}
			try {
				const data = await VoiceProfileApi.getVoiceProfileConsent();
				if (consentRequestIdRef.current !== requestId || !mountedRef.current) {
					return;
				}
				setConsent(data);
				consentRef.current = data;
				onConsentLoadedRef.current?.(data);
			} catch (error) {
				if (consentRequestIdRef.current !== requestId || !mountedRef.current) {
					return;
				}
				const code = resolveEnrollmentErrorCode(error);
				setErrorCode(code);
				setErrorMessage(formatEnrollmentError(error, code));
			} finally {
				if (consentRequestIdRef.current === requestId && mountedRef.current) {
					setConsentLoading(false);
				}
			}
		},
		[formatEnrollmentError],
	);

	// Forward-declared ref so submit & capture callbacks can invoke each other
	// cleanly without circular hook dependency chains.
	const beginCaptureForStageRef = useRef<
		(
			targetStage: "step1" | "step2" | "sample",
			options?: { preserveCoaching?: boolean },
		) => Promise<void>
	>(async () => {});

	const submitClips = useCallback(
		async (clips: {
			step1: RecordedVoiceClip | null;
			step2: RecordedVoiceClip | null;
			sample: RecordedVoiceClip | null;
		}) => {
			if (storyPreview) return;
			const sessionId = sessionIdRef.current;
			cancelActiveCapture();
			setCanRetrySubmit(false);
			setStage("saving");
			setShowSavingSpinner(true);

			try {
				let saved: VoiceProfile;
				if (mode === "add-sample") {
					if (!profileId || !clips.sample) {
						throw new Error("Voice sample is missing.");
					}
					saved = await VoiceProfileApi.addVoiceProfileSample(
						profileId,
						clips.sample.file,
					);
				} else {
					const activeConsent = consentRef.current;
					if (!activeConsent || !clips.step1 || !clips.step2) {
						throw new Error("Voice enrollment clips or consent are missing.");
					}
					saved = await VoiceProfileApi.createVoiceProfile({
						files: [clips.step1.file, clips.step2.file],
						consent_accepted: true,
						consent_version: activeConsent.consent_version,
						sensitivity: defaultSensitivity,
						is_default: true,
					});
				}
				if (!mountedRef.current || sessionIdRef.current !== sessionId) return;

				// Call onSuccess BEFORE painting Done so Settings reflects the active
				// profile and auto-enabled mode immediately behind the modal scrim.
				let radientSelected = false;
				try {
					const outcome = await onSuccessRef.current(saved, { mode });
					if (
						outcome &&
						typeof outcome === "object" &&
						"radientProviderSelected" in outcome &&
						(outcome as VoiceLockCalibrationSuccessInfo)
							.radientProviderSelected === true
					) {
						radientSelected = true;
					}
				} catch {
					// Enrollment succeeded server-side; still land cleanly on Done.
				}
				if (!mountedRef.current || sessionIdRef.current !== sessionId) return;
				setRadientProviderSelected(radientSelected);
				setStage("done");
			} catch (error) {
				if (!mountedRef.current || sessionIdRef.current !== sessionId) return;
				const code = resolveEnrollmentErrorCode(error);
				const message = formatEnrollmentError(error, code);

				// Server rejected an outdated consent token: clear stale consent
				// immediately so old terms cannot be re-submitted while fresh terms
				// load, and return to consent with disclosure open while keeping both
				// recorded clips intact.
				if (code === "consent_version_stale") {
					consentRef.current = null;
					setConsent(null);
					setConsentAccepted(false);
					setTermsOpen(true);
					setErrorCode(code);
					setErrorMessage(message);
					setStage("consent");
					void loadConsent({ preserveError: true });
					return;
				}

				// Server identified which enrollment clip failed (`sample_index: 0 | 1`):
				// preserve the OTHER passing clip and re-capture only the failed step.
				if (
					mode === "enroll" &&
					error instanceof VoiceProfileRequestError &&
					(error.sampleIndex === 0 || error.sampleIndex === 1)
				) {
					const targetStage: "step1" | "step2" =
						error.sampleIndex === 0 ? "step1" : "step2";
					if (targetStage === "step1") {
						step1ClipRef.current = null;
						setStep1Clip(null);
					} else {
						step2ClipRef.current = null;
						setStep2Clip(null);
					}
					setPreviousSpeakingStage(targetStage);
					setStage(targetStage);
					setCaptureState("retry");
					setRetryErrorCode(code);
					setRetryCoaching(message);
					setOtherClipSavedNotice(true);
					setCanRetrySubmit(false);
					const attemptId = ++attemptIdRef.current;
					clearPhaseTimer();
					phaseTimerRef.current = setTimeout(() => {
						if (
							attemptIdRef.current !== attemptId ||
							sessionIdRef.current !== sessionId ||
							!mountedRef.current
						)
							return;
						void beginCaptureForStageRef.current(targetStage, {
							preserveCoaching: true,
						});
					}, retryRearmDelayMs);
					return;
				}

				const fallbackStage: "step2" | "sample" =
					mode === "add-sample" ? "sample" : "step2";
				setPreviousSpeakingStage(fallbackStage);
				setStage(fallbackStage);
				setRetryErrorCode(code);
				setRetryCoaching(message);
				setOtherClipSavedNotice(false);

				if (AUDIO_RETRY_SERVER_CODES.has(code)) {
					if (fallbackStage === "sample") {
						sampleClipRef.current = null;
						setSampleClip(null);
					} else {
						step2ClipRef.current = null;
						setStep2Clip(null);
					}
					setCanRetrySubmit(false);
					setCaptureState("retry");
					const attemptId = ++attemptIdRef.current;
					clearPhaseTimer();
					phaseTimerRef.current = setTimeout(() => {
						if (
							attemptIdRef.current !== attemptId ||
							sessionIdRef.current !== sessionId ||
							!mountedRef.current
						)
							return;
						void beginCaptureForStageRef.current(fallbackStage, {
							preserveCoaching: true,
						});
					}, retryRearmDelayMs);
				} else {
					// Non-audio failure (e.g. personal_auth_required or transient 500):
					// pause mic and expose an explicit Retry CTA so clips aren't lost.
					setCaptureState("paused");
					setCanRetrySubmit(true);
				}
			}
		},
		[
			cancelActiveCapture,
			clearPhaseTimer,
			defaultSensitivity,
			formatEnrollmentError,
			loadConsent,
			mode,
			profileId,
			retryRearmDelayMs,
			storyPreview,
		],
	);

	const beginCaptureForStage = useCallback(
		async (
			targetStage: "step1" | "step2" | "sample",
			options?: { preserveCoaching?: boolean },
		) => {
			if (storyPreview) return;
			cancelActiveCapture();
			const attemptId = attemptIdRef.current;
			const abortController = new AbortController();
			captureAbortRef.current = abortController;

			setPreviousSpeakingStage(targetStage);
			setCaptureState("listening");
			setVoicedMs(0);
			setCaptureElapsedMs(0);
			setListeningManualFinishReady(false);
			setCaptureLowSignal(false);
			setCaptureClipping(false);
			setIdleNudge(false);
			setCanRetrySubmit(false);
			if (!options?.preserveCoaching) {
				setRetryCoaching(null);
				setRetryErrorCode(null);
				setOtherClipSavedNotice(false);
			}

			const stepKey = stepKeyForStage(targetStage);
			try {
				const handle = await startGuidedVoiceCapture({
					step: stepKey,
					fileBaseName: fileBaseNameForStage(targetStage),
					signal: abortController.signal,
					onStateChange: (next, meta) => {
						if (attemptIdRef.current !== attemptId || !mountedRef.current)
							return;
						setCaptureState(next);
						if (next === "speaking") {
							setIdleNudge(false);
							if (meta?.speechDetected) {
								setRetryCoaching(null);
								setRetryErrorCode(null);
								setOtherClipSavedNotice(false);
							}
						}
					},
					onProgress: (progress) => {
						if (attemptIdRef.current !== attemptId || !mountedRef.current)
							return;
						setVoicedMs(progress.voicedMs);
						setCaptureElapsedMs(progress.elapsedMs);
						setCaptureLowSignal(progress.lowSignal);
						setCaptureClipping(progress.clipping);
					},
					onIdleNudge: () => {
						if (attemptIdRef.current !== attemptId || !mountedRef.current)
							return;
						setIdleNudge(true);
					},
					onCaptured: (
						clip: RecordedVoiceClip,
						quality: LocalClipQualityResult,
					) => {
						if (attemptIdRef.current !== attemptId || !mountedRef.current)
							return;
						clearManualFinishTimer();
						captureHandleRef.current = null;
						captureAbortRef.current = null;
						setActiveStream(null);
						setActiveAnalyser(null);
						setCaptureElapsedMs(0);
						setListeningManualFinishReady(false);
						setCaptureLowSignal(false);
						setCaptureClipping(false);

						if (!quality.ok) {
							setCaptureState("retry");
							setRetryErrorCode(quality.issue);
							setRetryCoaching(
								t("ui.settings.speech.voice_lock.quality_coaching", {
									issue: quality.issue,
								}),
							);
							setOtherClipSavedNotice(false);
							clearPhaseTimer();
							phaseTimerRef.current = setTimeout(() => {
								if (attemptIdRef.current !== attemptId || !mountedRef.current)
									return;
								void beginCaptureForStageRef.current(targetStage, {
									preserveCoaching: true,
								});
							}, retryRearmDelayMs);
							return;
						}

						if (targetStage === "step1") {
							step1ClipRef.current = clip;
							setStep1Clip(clip);
						} else if (targetStage === "step2") {
							step2ClipRef.current = clip;
							setStep2Clip(clip);
						} else {
							sampleClipRef.current = clip;
							setSampleClip(clip);
						}

						setCaptureState("step_complete");
						setRetryCoaching(null);
						setRetryErrorCode(null);
						setOtherClipSavedNotice(false);

						clearPhaseTimer();
						phaseTimerRef.current = setTimeout(() => {
							if (attemptIdRef.current !== attemptId || !mountedRef.current)
								return;
							if (targetStage === "step1") {
								if (step2ClipRef.current) {
									// Returned from server sample_index=0 rejection: Step 2 is already saved.
									void submitClips({
										step1: clip,
										step2: step2ClipRef.current,
										sample: null,
									});
								} else {
									setStage("step2");
									void beginCaptureForStageRef.current("step2");
								}
							} else if (targetStage === "step2") {
								void submitClips({
									step1: step1ClipRef.current,
									step2: clip,
									sample: null,
								});
							} else {
								void submitClips({
									step1: null,
									step2: null,
									sample: clip,
								});
							}
						}, stepAdvanceDelayMs);
					},
					onError: (err) => {
						if (
							attemptIdRef.current !== attemptId ||
							isVoiceClipCancelledError(err) ||
							!mountedRef.current
						) {
							return;
						}
						clearManualFinishTimer();
						captureHandleRef.current = null;
						captureAbortRef.current = null;
						setActiveStream(null);
						setActiveAnalyser(null);
						setCaptureElapsedMs(0);
						setListeningManualFinishReady(false);
						if (isMicrophoneAccessError(err)) {
							setMicErrorDetail(null);
							setStage("mic_error");
						} else {
							setCaptureState("paused");
							setRetryErrorCode("unknown");
							setRetryCoaching(
								err.message ||
									t("ui.settings.speech.voice_lock.enrollment_error", {
										code: "unknown",
									}),
							);
						}
					},
				});

				if (
					attemptIdRef.current !== attemptId ||
					abortController.signal.aborted ||
					!mountedRef.current
				) {
					handle.cancel();
					return;
				}
				captureHandleRef.current = handle;
				setActiveStream(handle.stream);
				setActiveAnalyser(handle.analyser);
				clearManualFinishTimer();
				manualFinishTimerRef.current = setTimeout(() => {
					if (attemptIdRef.current !== attemptId || !mountedRef.current) return;
					setListeningManualFinishReady(true);
				}, LISTENING_MANUAL_FINISH_DELAY_MS);
			} catch (error) {
				if (
					attemptIdRef.current !== attemptId ||
					isVoiceClipCancelledError(error) ||
					!mountedRef.current
				) {
					return;
				}
				captureAbortRef.current = null;
				setActiveStream(null);
				setActiveAnalyser(null);
				if (isMicrophoneAccessError(error)) {
					setMicErrorDetail(null);
					setStage("mic_error");
				} else {
					setCaptureState("paused");
					setRetryErrorCode("unknown");
					setRetryCoaching(
						error instanceof Error && error.message
							? error.message
							: t("ui.settings.speech.voice_lock.enrollment_error", {
									code: "unknown",
								}),
					);
				}
			}
		},
		[
			cancelActiveCapture,
			clearManualFinishTimer,
			clearPhaseTimer,
			retryRearmDelayMs,
			stepAdvanceDelayMs,
			storyPreview,
			submitClips,
		],
	);
	beginCaptureForStageRef.current = beginCaptureForStage;

	// Reset walkthrough state whenever the dialog opens or closes.
	useEffect(() => {
		if (storyPreview) return;
		if (!open) {
			sessionIdRef.current += 1;
			consentRequestIdRef.current += 1;
			cancelActiveCapture();
			setConsentAccepted(false);
			setTermsOpen(false);
			setStep1Clip(null);
			setStep2Clip(null);
			setSampleClip(null);
			step1ClipRef.current = null;
			step2ClipRef.current = null;
			sampleClipRef.current = null;
			setErrorCode(null);
			setErrorMessage(null);
			setRetryCoaching(null);
			setRetryErrorCode(null);
			setOtherClipSavedNotice(false);
			setCanRetrySubmit(false);
			setMicErrorDetail(null);
			setShowSavingSpinner(true);
			setRadientProviderSelected(false);
			setStage(mode === "add-sample" ? "sample" : "consent");
			setCaptureState("listening");
			return;
		}

		sessionIdRef.current += 1;
		setConsentAccepted(false);
		setTermsOpen(false);
		setStep1Clip(null);
		setStep2Clip(null);
		setSampleClip(null);
		step1ClipRef.current = null;
		step2ClipRef.current = null;
		sampleClipRef.current = null;
		setErrorCode(null);
		setErrorMessage(null);
		setRetryCoaching(null);
		setRetryErrorCode(null);
		setOtherClipSavedNotice(false);
		setCanRetrySubmit(false);
		setMicErrorDetail(null);
		setShowSavingSpinner(true);
		setRadientProviderSelected(false);

		if (mode === "enroll") {
			setStage("consent");
			setCaptureState("listening");
			void loadConsent();
		} else {
			setConsent(null);
			consentRef.current = null;
			setConsentLoading(false);
			setStage("sample");
			void beginCaptureForStageRef.current("sample");
		}
		return () => {
			sessionIdRef.current += 1;
			consentRequestIdRef.current += 1;
			cancelActiveCapture();
		};
	}, [open, mode, loadConsent, cancelActiveCapture, storyPreview]);

	// Focus management on stage transitions: focus the stage title on speaking
	// and mic-error steps, and focus the primary Done CTA when setup completes.
	useEffect(() => {
		if (!open || storyPreview) return;
		if (stage === "done") {
			doneButtonRef.current?.focus();
			return;
		}
		if (
			stage === "step1" ||
			stage === "step2" ||
			stage === "sample" ||
			stage === "mic_error"
		) {
			stageHeadingRef.current?.focus();
		}
	}, [open, stage, storyPreview]);

	const handleDialogOpenChange = useCallback(
		(nextOpen: boolean) => {
			if (!nextOpen && stage === "saving") {
				return;
			}
			if (!nextOpen) {
				sessionIdRef.current += 1;
				consentRequestIdRef.current += 1;
				cancelActiveCapture();
			}
			onOpenChange(nextOpen);
		},
		[cancelActiveCapture, onOpenChange, stage],
	);

	const handleConsentContinue = () => {
		if (!consent || !consentAccepted || consentLoading) return;
		setErrorCode(null);
		setErrorMessage(null);
		if (step1ClipRef.current && step2ClipRef.current) {
			void submitClips({
				step1: step1ClipRef.current,
				step2: step2ClipRef.current,
				sample: null,
			});
			return;
		}
		setStage("step1");
		void beginCaptureForStage("step1");
	};

	const handleBackToStep1 = () => {
		cancelActiveCapture();
		setStage("step1");
		void beginCaptureForStage("step1");
	};

	const handleTogglePauseMic = () => {
		if (stage !== "step1" && stage !== "step2" && stage !== "sample") return;
		if (captureState === "paused") {
			void beginCaptureForStage(stage);
			return;
		}
		cancelActiveCapture();
		setCaptureState("paused");
	};

	const handleDoneSpeaking = () => {
		const active = captureHandleRef.current;
		if (!active) return;
		setCaptureState("checking");
		void active.finishNow();
	};

	const handleRetryMic = () => {
		setStage(previousSpeakingStage);
		void beginCaptureForStage(previousSpeakingStage);
	};

	const handleRetrySubmit = () => {
		void submitClips({
			step1: step1ClipRef.current,
			step2: step2ClipRef.current,
			sample: sampleClipRef.current,
		});
	};

	const remainingDisclosureItems = consent
		? (
				[
					["enrollment_processing", consent.disclosure.enrollment_processing],
					["storage_and_encryption", consent.disclosure.storage_and_encryption],
					["retention_and_erasure", consent.disclosure.retention_and_erasure],
					["batch_scratch_handling", consent.disclosure.batch_scratch_handling],
					[
						"transcription_vendor_terms",
						consent.disclosure.transcription_vendor_terms,
					],
				] as const
			).filter(([, line]) => line.trim().length > 0)
		: [];

	const showStepper =
		mode === "enroll" &&
		(stage === "consent" || stage === "step1" || stage === "step2");
	const stepperValue = stage === "consent" ? 1 : stage === "step1" ? 2 : 3;
	const hasBothClipsRetained = step1Clip !== null && step2Clip !== null;
	const isSpeakingStage =
		stage === "step1" || stage === "step2" || stage === "sample";
	const currentStepKey = stepKeyForStage(stage);
	const voicedPct = Math.min(
		100,
		Math.max(0, Math.round((voicedMs / GUIDED_TARGET_VOICED_MS) * 100)),
	);
	const canRetryClips =
		canRetrySubmit &&
		(mode === "add-sample"
			? sampleClip !== null
			: step1Clip !== null && step2Clip !== null);
	// Always offer "Done speaking" once speech is detected (or on MediaRecorder
	// fallback), and after 1.5 s of active listening so no speaker can ever get
	// trapped without a manual completion action.
	const showDoneSpeaking =
		captureState === "speaking" ||
		(captureState === "listening" &&
			activeStream !== null &&
			(captureElapsedMs >= LISTENING_MANUAL_FINISH_DELAY_MS ||
				listeningManualFinishReady));

	return (
		<Dialog open={open} onOpenChange={handleDialogOpenChange}>
			<DialogContent
				variant="floating"
				surface="raised"
				closeDisabled={stage === "saving"}
				closeLabel={t("ui.settings.speech.voice_lock.dismiss_setup")}
				onEscapeKeyDown={(event) => {
					if (stage === "saving") event.preventDefault();
				}}
				onPointerDownOutside={(event) => {
					if (stage === "saving") event.preventDefault();
				}}
				onInteractOutside={(event) => {
					if (stage === "saving") event.preventDefault();
				}}
				className={cn(
					"flex max-h-[calc(100vh-2rem)] w-[min(540px,calc(100vw-2rem))] max-w-[540px] flex-col gap-0 overflow-hidden p-0",
					mode === "add-sample" ? "min-h-[420px]" : "min-h-[460px]",
				)}
				data-voice-lock-calibration-modal=""
				data-voice-lock-step={stage}
			>
				{/* Top strip: centered 3-segment capsule stepper clear of the corner close button in LTR & RTL. */}
				<div className="flex h-12 shrink-0 items-center justify-center px-8 pt-5">
					{showStepper && (
						<div
							role="progressbar"
							tabIndex={-1}
							aria-valuemin={1}
							aria-valuemax={3}
							aria-valuenow={stepperValue}
							aria-label={t(
								"ui.settings.speech.voice_lock.step_progress_label",
								{
									current: formatNumber(stepperValue),
									total: formatNumber(3),
								},
							)}
							data-voice-lock-stepper=""
							className="mx-10 flex w-full max-w-[200px] items-center gap-2 focus:outline-none"
						>
							{[1, 2, 3].map((segment) => (
								<span
									key={segment}
									className={cn(
										"h-1 flex-1 rounded-full transition-colors",
										segment <= stepperValue ? "bg-accent" : "bg-control",
									)}
								/>
							))}
						</div>
					)}
				</div>

				{/* Stage 1: Consent (enroll only) */}
				{stage === "consent" && (
					<>
						<div className="flex min-h-0 flex-1 flex-col items-center gap-4 overflow-y-auto overscroll-contain px-8 pt-2 pb-4">
							<div className="flex flex-col items-center gap-2.5 text-center">
								<div
									aria-hidden="true"
									className="flex size-11 items-center justify-center rounded-full bg-accent-wash text-accent"
								>
									<AudioLines className="size-5" />
								</div>
								<DialogTitle
									ref={stageHeadingRef}
									tabIndex={-1}
									className="text-balance text-title text-ink focus:outline-none"
								>
									{t("ui.settings.speech.voice_lock.setup_title")}
								</DialogTitle>
								<DialogDescription className="max-w-[44ch] text-body-sm text-ink-muted">
									{t("ui.settings.speech.voice_lock.setup_description")}
								</DialogDescription>
							</div>

							<section
								data-voice-lock-consent=""
								className="flex w-full max-w-[460px] flex-col gap-3 text-start"
							>
								{errorMessage && (
									<Alert
										variant="warning"
										role="alert"
										data-voice-lock-error={errorCode ?? "unknown"}
									>
										{errorMessage}
									</Alert>
								)}

								{consentLoading && (
									<p className="flex items-center gap-2 text-body-sm text-ink-muted">
										<Spinner />
										{t("ui.settings.speech.voice_lock.modal_status", {
											status: "loading_consent",
											seconds: formatSeconds(0),
										})}
									</p>
								)}

								{!consentLoading && !consent && (
									<div className="flex items-center justify-end">
										<Button
											type="button"
											variant="secondary"
											size="sm"
											onClick={() => void loadConsent()}
										>
											{t("ui.common.actions.retry_again")}
										</Button>
									</div>
								)}

								{!consentLoading && consent && (
									<>
										<p className="text-body-sm text-ink">
											{consent.disclosure.summary}
										</p>

										<div data-voice-lock-consent-details="">
											<Disclosure
												open={termsOpen}
												onOpenChange={setTermsOpen}
												chevronClassName="text-ink-muted"
												summary={
													<span className="flex min-w-0 flex-1 items-baseline justify-between gap-2">
														<span className="text-body-sm text-ink-muted">
															{t(
																"ui.settings.speech.voice_lock.consent_terms_label",
															)}
														</span>
														<span className="shrink-0 whitespace-nowrap font-mono text-mono-sm text-ink-dim">
															{consent.consent_version}
														</span>
													</span>
												}
											>
												<ul className="flex flex-col gap-2 text-meta text-ink-muted">
													{remainingDisclosureItems.map(([key, line]) => (
														<li key={key}>{line}</li>
													))}
												</ul>
											</Disclosure>
										</div>

										<label
											htmlFor={consentCheckboxId}
											className="flex cursor-pointer items-start gap-2.5 pt-1 text-body-sm text-ink"
										>
											<Checkbox
												id={consentCheckboxId}
												data-voice-lock-consent-checkbox=""
												checked={consentAccepted}
												onCheckedChange={(checked) => {
													const next = checked === true;
													setConsentAccepted(next);
													if (!next) {
														// Revoking consent immediately aborts any pending/active capture (D1).
														cancelActiveCapture();
													} else if (errorCode === "consent_version_stale") {
														setErrorCode(null);
														setErrorMessage(null);
													}
												}}
												className="mt-0.5"
											/>
											<span className="min-w-0">
												{t("ui.settings.speech.voice_lock.consent_checkbox", {
													version: consent.consent_version,
												})}
											</span>
										</label>
									</>
								)}
							</section>
						</div>

						<div className="flex shrink-0 items-center justify-between gap-3 px-8 pt-2 pb-6">
							<Button
								type="button"
								variant="ghost"
								onClick={() => handleDialogOpenChange(false)}
							>
								{t("ui.common.actions.cancel")}
							</Button>
							<Button
								type="button"
								variant="primary"
								data-voice-lock-consent-continue=""
								disabled={!consent || !consentAccepted || consentLoading}
								onClick={handleConsentContinue}
							>
								{hasBothClipsRetained
									? t("ui.settings.speech.voice_lock.consent_continue_save")
									: t("ui.settings.speech.voice_lock.consent_continue")}
							</Button>
						</div>
					</>
				)}

				{/* Stages 2 & 3 / Add Sample: Speaking walkthrough */}
				{isSpeakingStage && (
					<>
						<div className="flex flex-1 flex-col items-center justify-center gap-6 px-8 py-4 text-center">
							<div className="flex flex-col items-center gap-2">
								<p className="font-medium text-meta text-ink-dim">
									{t("ui.settings.speech.voice_lock.step_caption", {
										step: currentStepKey,
									})}
								</p>
								<DialogTitle
									ref={stageHeadingRef}
									tabIndex={-1}
									className="font-medium text-body-sm text-ink-muted focus:outline-none"
								>
									{t("ui.settings.speech.voice_lock.step_instruction", {
										step: currentStepKey,
									})}
								</DialogTitle>
								<DialogDescription className="sr-only">
									{t("ui.settings.speech.voice_lock.setup_description")}
								</DialogDescription>
							</div>

							<p
								data-voice-lock-phrase=""
								className="max-w-[36ch] text-balance font-semibold text-title text-ink leading-[1.35]"
							>
								{t("ui.settings.speech.voice_lock.step_phrase", {
									step: currentStepKey,
								})}
							</p>

							<div className="flex h-20 w-full max-w-[360px] items-center justify-center">
								{captureState === "step_complete" ? (
									<div
										data-voice-lock-step-complete=""
										className="flex size-10 items-center justify-center rounded-full bg-success-wash text-success"
									>
										<Check aria-hidden="true" className="size-5" />
									</div>
								) : (
									<VoiceLockWaveform
										variant="hero"
										className="h-20 w-full max-w-[360px]"
										state={waveformStateForCapture(captureState)}
										stream={activeStream}
										analyser={activeAnalyser}
										level={storyPreview?.waveformLevel}
										clipping={captureClipping}
										lowSignal={captureLowSignal}
									/>
								)}
							</div>

							<div
								aria-live="polite"
								className="flex min-h-12 w-full max-w-[420px] flex-col items-center justify-center gap-2"
							>
								{retryCoaching && captureState !== "step_complete" && (
									<div
										data-voice-lock-error={retryErrorCode ?? "quality_retry"}
										className="flex flex-col items-center gap-1 text-body-sm text-ink"
									>
										<span className="flex items-start gap-1.5 text-start">
											<TriangleAlert
												aria-hidden="true"
												className="mt-0.5 size-4 shrink-0 text-warning"
											/>
											<span>{retryCoaching}</span>
										</span>
										{otherClipSavedNotice && (
											<span className="text-meta text-ink-muted">
												{t(
													"ui.settings.speech.voice_lock.other_recording_saved",
												)}
											</span>
										)}
									</div>
								)}
								{captureState === "step_complete" ? (
									<span className="font-medium text-body-sm text-success">
										{t("ui.settings.speech.voice_lock.walkthrough_status", {
											status: "got_it",
										})}
									</span>
								) : captureState === "checking" ? (
									<span className="text-body-sm text-ink-muted">
										{t("ui.settings.speech.voice_lock.walkthrough_status", {
											status: "checking",
										})}
									</span>
								) : captureState === "paused" ? (
									<span className="text-body-sm text-ink-muted">
										{t("ui.settings.speech.voice_lock.walkthrough_status", {
											status: "paused",
										})}
									</span>
								) : captureState === "speaking" ? (
									<>
										<span
											className={cn(
												"text-body-sm",
												captureLowSignal ? "text-warning" : "text-ink-muted",
											)}
										>
											{captureLowSignal
												? t(
														"ui.settings.speech.voice_lock.walkthrough_status",
														{
															status: "low_signal",
														},
													)
												: voicedMs >= 2000
													? t(
															"ui.settings.speech.voice_lock.walkthrough_status",
															{
																status: "finish_hint",
															},
														)
													: t(
															"ui.settings.speech.voice_lock.walkthrough_status",
															{
																status: "speaking",
															},
														)}
										</span>
										<div
											aria-hidden="true"
											className="h-1 w-28 overflow-hidden rounded-full bg-sunken"
										>
											<div
												className="h-full rounded-full bg-accent transition-[width] duration-100"
												style={{ width: `${voicedPct}%` }}
											/>
										</div>
									</>
								) : captureState === "listening" ? (
									<span className="text-body-sm text-ink-muted">
										{t("ui.settings.speech.voice_lock.walkthrough_status", {
											status: idleNudge ? "idle_nudge" : "listening",
										})}
									</span>
								) : null}
							</div>
						</div>

						<div className="flex shrink-0 items-center justify-between gap-3 px-8 pt-2 pb-6">
							<div className="flex items-center gap-2">
								{stage === "step2" ? (
									<Button
										type="button"
										variant="ghost"
										data-voice-lock-back=""
										onClick={handleBackToStep1}
									>
										{t("ui.settings.speech.voice_lock.back")}
									</Button>
								) : (
									<Button
										type="button"
										variant="ghost"
										onClick={() => handleDialogOpenChange(false)}
									>
										{t("ui.common.actions.cancel")}
									</Button>
								)}
								{captureState !== "step_complete" &&
									captureState !== "checking" && (
										<Button
											type="button"
											variant="ghost"
											data-voice-lock-pause-mic=""
											onClick={handleTogglePauseMic}
										>
											{captureState === "paused"
												? t("ui.settings.speech.voice_lock.resume_listening")
												: t("ui.settings.speech.voice_lock.pause_mic")}
										</Button>
									)}
							</div>

							<div className="flex items-center gap-2">
								{canRetryClips && (
									<Button
										type="button"
										variant="primary"
										data-voice-lock-retry-submit=""
										onClick={handleRetrySubmit}
									>
										{t("ui.common.actions.retry_again")}
									</Button>
								)}
								{showDoneSpeaking && (
									<Button
										type="button"
										variant="primary"
										data-voice-lock-done-speaking=""
										onClick={handleDoneSpeaking}
									>
										{t("ui.settings.speech.voice_lock.done_speaking")}
									</Button>
								)}
							</div>
						</div>
					</>
				)}

				{/* Microphone error stage */}
				{stage === "mic_error" && (
					<>
						<div className="flex flex-1 flex-col items-center justify-center gap-4 px-8 py-6 text-center">
							<div
								aria-hidden="true"
								className="flex size-11 items-center justify-center rounded-full bg-warning-wash text-warning"
							>
								<MicOff className="size-5" />
							</div>
							<DialogTitle
								ref={stageHeadingRef}
								tabIndex={-1}
								className="text-balance text-title text-ink focus:outline-none"
							>
								{t("ui.settings.speech.voice_lock.mic_error_title")}
							</DialogTitle>
							<DialogDescription className="max-w-[40ch] text-body-sm text-ink-muted">
								{micErrorDetail ??
									t("ui.settings.speech.voice_lock.mic_error_description")}
							</DialogDescription>
						</div>

						<div className="flex shrink-0 items-center justify-between gap-3 px-8 pt-2 pb-6">
							<Button
								type="button"
								variant="ghost"
								onClick={() => handleDialogOpenChange(false)}
							>
								{t("ui.common.actions.cancel")}
							</Button>
							<Button
								type="button"
								variant="primary"
								data-voice-lock-retry-mic=""
								onClick={handleRetryMic}
							>
								{t("ui.settings.speech.voice_lock.try_mic_again")}
							</Button>
						</div>
					</>
				)}

				{/* Saving stage */}
				{stage === "saving" && (
					<div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 pb-10 text-center">
						<div className="flex size-11 items-center justify-center">
							{showSavingSpinner && <Spinner />}
						</div>
						<DialogTitle className="text-title text-ink">
							{t("ui.settings.speech.voice_lock.saving_title")}
						</DialogTitle>
						<DialogDescription className="text-body-sm text-ink-muted">
							{t("ui.settings.speech.voice_lock.saving_subtitle")}
						</DialogDescription>
					</div>
				)}

				{/* Done stage */}
				{stage === "done" && (
					<>
						<div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 py-6 text-center">
							<div
								aria-hidden="true"
								className="flex size-11 items-center justify-center rounded-full bg-success-wash text-success"
							>
								<Check className="size-5" />
							</div>
							<DialogTitle className="text-balance text-title text-ink">
								{mode === "add-sample"
									? t("ui.settings.speech.voice_lock.done_title_sample")
									: t("ui.settings.speech.voice_lock.done_title_enroll")}
							</DialogTitle>
							<DialogDescription className="max-w-[40ch] text-body-sm text-ink-muted">
								{mode === "add-sample"
									? t("ui.settings.speech.voice_lock.done_description_sample")
									: t("ui.settings.speech.voice_lock.done_description_enroll")}
							</DialogDescription>
							{mode === "enroll" && radientProviderSelected && (
								<p
									data-voice-lock-radient-selected=""
									className="text-meta text-ink-muted"
								>
									{t("ui.settings.speech.voice_lock.done_radient_selected")}
								</p>
							)}
						</div>

						<div className="flex shrink-0 items-center justify-center px-8 pt-2 pb-6">
							<Button
								ref={doneButtonRef}
								type="button"
								variant="primary"
								data-voice-lock-done=""
								onClick={() => handleDialogOpenChange(false)}
							>
								{t("ui.settings.speech.voice_lock.done")}
							</Button>
						</div>
					</>
				)}
			</DialogContent>
		</Dialog>
	);
};
