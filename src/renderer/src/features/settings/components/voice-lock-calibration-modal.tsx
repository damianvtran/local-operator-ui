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
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@shared/components/ui";
import { formatNumber, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { voiceLockFailureMessage } from "@shared/lib/voice-lock-dictation";
import {
	type RecordedVoiceClip,
	type VoiceClipRecorderHandle,
	isVoiceClipCancelledError,
	startVoiceClipRecorder,
} from "@shared/lib/voice-lock-recorder";
import { Check, Mic, Square } from "lucide-react";
import {
	type FC,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";

const CALIBRATION_MAX_MS = 8000;

const KNOWN_ENROLLMENT_CODES: ReadonlySet<string> = new Set([
	"enrollment_too_short",
	"enrollment_low_snr",
	"enrollment_clipped",
	"enrollment_multi_speaker_detected",
	"consent_version_stale",
	"personal_auth_required",
]);

const ENROLLMENT_CODE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
	["enrollment_too_short", /\benrollment_too_short\b/i],
	["enrollment_low_snr", /\benrollment_low_snr\b/i],
	["enrollment_clipped", /\benrollment_clipped\b/i],
	[
		"enrollment_multi_speaker_detected",
		/\benrollment_multi_speaker_detected\b/i,
	],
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

const STEP_HEADING_COLON_RE = /[:：]/;

function extractStepHeading(prompt: string): string {
	const split = prompt.split(STEP_HEADING_COLON_RE);
	return split[0]?.trim() || prompt;
}

export type VoiceLockCalibrationModalProps = {
	open: boolean;
	mode: "enroll" | "add-sample";
	profileId?: string;
	defaultSensitivity: VoiceLockSensitivity;
	onOpenChange: (open: boolean) => void;
	onSuccess: (profile: VoiceProfile) => void;
	onConsentLoaded?: (consent: VoiceProfileConsent) => void;
};

/**
 * 2-step Voice Lock calibration modal (RFC §5.2, §6.3, §10.2).
 *
 * Strictly binds enrollment to the server-issued `consent_version` fetched live
 * from `GET /v1/stt/voice-profiles/consent` and displays the exact server
 * privacy/retention disclosure text before collecting:
 *   - Step 1: 5–8 s normal voice sample
 *   - Step 2: 5–8 s quieter / off-axis sample (required for enrollment; improves quiet recall like S3)
 */
export const VoiceLockCalibrationModal: FC<VoiceLockCalibrationModalProps> = ({
	open,
	mode,
	profileId,
	defaultSensitivity,
	onOpenChange,
	onSuccess,
	onConsentLoaded,
}) => {
	useI18nLocale();
	const consentCheckboxId = useId();
	const recorderRef = useRef<VoiceClipRecorderHandle | null>(null);
	const recordAbortRef = useRef<AbortController | null>(null);
	const attemptIdRef = useRef(0);
	const consentRequestIdRef = useRef(0);
	const mountedRef = useRef(true);
	const onConsentLoadedRef = useRef(onConsentLoaded);
	onConsentLoadedRef.current = onConsentLoaded;

	const [consent, setConsent] = useState<VoiceProfileConsent | null>(null);
	const [consentLoading, setConsentLoading] = useState(false);
	const [consentAccepted, setConsentAccepted] = useState(false);
	const [step1Clip, setStep1Clip] = useState<RecordedVoiceClip | null>(null);
	const [step2Clip, setStep2Clip] = useState<RecordedVoiceClip | null>(null);
	const [recordingStep, setRecordingStep] = useState<1 | 2 | null>(null);
	const [elapsedMs, setElapsedMs] = useState(0);
	const [submitting, setSubmitting] = useState(false);
	const [errorCode, setErrorCode] = useState<string | null>(null);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);

	const cancelActiveRecording = useCallback(() => {
		attemptIdRef.current += 1;
		recordAbortRef.current?.abort();
		recordAbortRef.current = null;
		const active = recorderRef.current;
		recorderRef.current = null;
		active?.cancel();
		if (mountedRef.current) {
			setRecordingStep(null);
			setElapsedMs(0);
		}
	}, []);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			attemptIdRef.current += 1;
			consentRequestIdRef.current += 1;
			recordAbortRef.current?.abort();
			recordAbortRef.current = null;
			const active = recorderRef.current;
			recorderRef.current = null;
			active?.cancel();
		};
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
				onConsentLoadedRef.current?.(data);
			} catch (error) {
				if (consentRequestIdRef.current !== requestId || !mountedRef.current) {
					return;
				}
				const code = resolveEnrollmentErrorCode(error);
				setErrorCode(code);
				setErrorMessage(
					code !== "unknown"
						? t("ui.settings.speech.voice_lock.enrollment_error", { code })
						: (voiceLockFailureMessage(error) ??
								(error instanceof Error && error.message
									? error.message
									: t("ui.settings.speech.voice_lock.enrollment_error", {
											code: "unknown",
										}))),
				);
			} finally {
				if (consentRequestIdRef.current === requestId && mountedRef.current) {
					setConsentLoading(false);
				}
			}
		},
		[],
	);

	useEffect(() => {
		if (!open) {
			consentRequestIdRef.current += 1;
			cancelActiveRecording();
			setConsentAccepted(false);
			setStep1Clip(null);
			setStep2Clip(null);
			setErrorCode(null);
			setErrorMessage(null);
			setSubmitting(false);
			return;
		}
		setConsentAccepted(false);
		setStep1Clip(null);
		setStep2Clip(null);
		setErrorCode(null);
		setErrorMessage(null);
		setSubmitting(false);
		if (mode === "enroll") {
			void loadConsent();
		} else {
			setConsent(null);
			setConsentLoading(false);
		}
		return () => {
			consentRequestIdRef.current += 1;
			cancelActiveRecording();
		};
	}, [open, mode, loadConsent, cancelActiveRecording]);

	const handleDialogOpenChange = useCallback(
		(nextOpen: boolean) => {
			if (!nextOpen) {
				consentRequestIdRef.current += 1;
				cancelActiveRecording();
			}
			onOpenChange(nextOpen);
		},
		[cancelActiveRecording, onOpenChange],
	);

	const handleToggleRecord = async (step: 1 | 2) => {
		setErrorCode(null);
		setErrorMessage(null);
		if (recordingStep === step) {
			// If getUserMedia is still in flight, Stop cancels the pending acquisition.
			if (!recorderRef.current) {
				cancelActiveRecording();
				return;
			}
			const attemptId = attemptIdRef.current;
			const active = recorderRef.current;
			recorderRef.current = null;
			recordAbortRef.current = null;
			try {
				const clip = await active.stop();
				if (attemptIdRef.current !== attemptId || !mountedRef.current) return;
				if (step === 1) setStep1Clip(clip);
				else setStep2Clip(clip);
			} catch (error) {
				if (
					attemptIdRef.current !== attemptId ||
					isVoiceClipCancelledError(error) ||
					!mountedRef.current
				) {
					return;
				}
				setErrorMessage(
					error instanceof Error && error.message
						? error.message
						: t("ui.settings.speech.voice_lock.enrollment_error", {
								code: "unknown",
							}),
				);
			} finally {
				if (attemptIdRef.current === attemptId && mountedRef.current) {
					setRecordingStep(null);
					setElapsedMs(0);
				}
			}
			return;
		}

		cancelActiveRecording();
		const attemptId = attemptIdRef.current;
		const abortController = new AbortController();
		recordAbortRef.current = abortController;
		setRecordingStep(step);
		setElapsedMs(0);
		try {
			const handle = await startVoiceClipRecorder({
				maxDurationMs: CALIBRATION_MAX_MS,
				fileBaseName:
					mode === "add-sample"
						? "voice-lock-sample"
						: step === 1
							? "voice-lock-normal"
							: "voice-lock-quiet",
				signal: abortController.signal,
				onTick: (ms) => {
					if (attemptIdRef.current === attemptId && mountedRef.current) {
						setElapsedMs(ms);
					}
				},
				onAutoStop: (clip) => {
					if (attemptIdRef.current !== attemptId || !mountedRef.current) return;
					recorderRef.current = null;
					recordAbortRef.current = null;
					setRecordingStep(null);
					setElapsedMs(0);
					if (step === 1) setStep1Clip(clip);
					else setStep2Clip(clip);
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
			recorderRef.current = handle;
		} catch (error) {
			if (
				attemptIdRef.current !== attemptId ||
				isVoiceClipCancelledError(error) ||
				!mountedRef.current
			) {
				return;
			}
			recordAbortRef.current = null;
			setRecordingStep(null);
			setElapsedMs(0);
			setErrorMessage(
				error instanceof Error && error.message
					? error.message
					: t("ui.settings.speech.voice_lock.enrollment_error", {
							code: "unknown",
						}),
			);
		}
	};

	const handleSubmit = async () => {
		if (!step1Clip || submitting || recordingStep !== null) return;
		if (mode === "enroll" && (!consent || !consentAccepted || !step2Clip)) {
			return;
		}
		if (mode === "add-sample" && !profileId) return;

		setSubmitting(true);
		setErrorCode(null);
		setErrorMessage(null);
		try {
			let saved: VoiceProfile;
			if (mode === "add-sample" && profileId) {
				saved = await VoiceProfileApi.addVoiceProfileSample(
					profileId,
					step1Clip.file,
				);
			} else {
				const files = [step1Clip.file, (step2Clip as RecordedVoiceClip).file];
				saved = await VoiceProfileApi.createVoiceProfile({
					files,
					consent_accepted: true,
					consent_version: consent?.consent_version ?? "",
					sensitivity: defaultSensitivity,
					is_default: true,
				});
			}
			if (!mountedRef.current) return;
			onSuccess(saved);
			handleDialogOpenChange(false);
		} catch (error) {
			if (!mountedRef.current) return;
			const code = resolveEnrollmentErrorCode(error);
			setErrorCode(code);
			setErrorMessage(
				code !== "unknown"
					? t("ui.settings.speech.voice_lock.enrollment_error", { code })
					: (voiceLockFailureMessage(error) ??
							(error instanceof Error && error.message
								? error.message
								: t("ui.settings.speech.voice_lock.enrollment_error", {
										code: "unknown",
									}))),
			);
			// Server rejected a stale consent token: immediately fetch the newest
			// terms and require fresh explicit opt-in while keeping recorded clips.
			if (code === "consent_version_stale") {
				setConsentAccepted(false);
				void loadConsent({ preserveError: true });
			}
		} finally {
			if (mountedRef.current) {
				setSubmitting(false);
			}
		}
	};

	const canSubmit =
		!submitting &&
		recordingStep === null &&
		step1Clip !== null &&
		(mode === "add-sample"
			? Boolean(profileId)
			: consent !== null && consentAccepted && step2Clip !== null);

	const disclosureItems = consent
		? (
				[
					["summary", consent.disclosure.summary],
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

	const step1Prompt = t("ui.settings.speech.voice_lock.step_prompt", {
		step: mode === "add-sample" ? "sample" : "normal",
	});
	const step2Prompt = t("ui.settings.speech.voice_lock.step_prompt", {
		step: "quiet",
	});
	const step1ActionLabel =
		recordingStep === 1
			? t("ui.common.speech.speak_control.stop")
			: t("ui.chat.composer.start_recording");
	const step2ActionLabel =
		recordingStep === 2
			? t("ui.common.speech.speak_control.stop")
			: t("ui.chat.composer.start_recording");

	return (
		<Dialog open={open} onOpenChange={handleDialogOpenChange}>
			<DialogContent
				closeDisabled={submitting}
				className="flex max-h-[calc(100vh-2rem)] max-w-lg flex-col overflow-hidden"
				data-voice-lock-calibration-modal=""
			>
				<DialogHeader className="shrink-0">
					<DialogTitle>
						{mode === "add-sample"
							? t("ui.settings.speech.voice_lock.add_sample")
							: t("ui.settings.speech.voice_lock.calibrate")}
					</DialogTitle>
					<DialogDescription>
						{t("ui.settings.speech.voice_lock.description")}
					</DialogDescription>
				</DialogHeader>

				<div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pe-1">
					{mode === "enroll" && (
						<section
							data-voice-lock-consent=""
							className="flex flex-col gap-3 rounded-md border border-hairline bg-sunken p-3"
						>
							{consentLoading && (
								<p className="flex items-center gap-2 text-body-sm text-ink-muted">
									<Spinner />
									{t("ui.settings.speech.voice_lock.modal_status", {
										status: "loading_consent",
										seconds: formatSeconds(0),
									})}
								</p>
							)}
							{!consentLoading && consent && (
								<>
									<ul className="flex max-h-40 flex-col gap-1.5 overflow-y-auto text-meta text-ink-muted">
										{disclosureItems.map(([key, line]) => (
											<li key={key}>{line}</li>
										))}
									</ul>
									<label
										htmlFor={consentCheckboxId}
										className="flex cursor-pointer items-start gap-2 text-body-sm text-ink"
									>
										<Checkbox
											id={consentCheckboxId}
											data-voice-lock-consent-checkbox=""
											checked={consentAccepted}
											disabled={submitting}
											onCheckedChange={(checked) => {
												const next = checked === true;
												setConsentAccepted(next);
												if (!next) {
													// Revoking consent immediately aborts any pending/active take (D1).
													cancelActiveRecording();
												} else if (errorCode === "consent_version_stale") {
													setErrorCode(null);
													setErrorMessage(null);
												}
											}}
											className="mt-0.5"
										/>
										<span>
											{t("ui.settings.speech.voice_lock.consent_checkbox", {
												version: consent.consent_version,
											})}
										</span>
									</label>
								</>
							)}
							{!consentLoading && !consent && (
								<div className="flex items-center justify-end">
									<Button
										type="button"
										variant="secondary"
										size="sm"
										onClick={() => void loadConsent()}
									>
										{t("ui.common.actions.retry")}
									</Button>
								</div>
							)}
						</section>
					)}

					<section className="flex flex-col gap-2 rounded-md border border-hairline p-3">
						<p className="text-body-sm text-ink">{step1Prompt}</p>
						<div className="flex items-center gap-3">
							<Button
								type="button"
								variant={recordingStep === 1 ? "danger" : "secondary"}
								size="sm"
								data-voice-lock-record-step1=""
								aria-label={`${step1ActionLabel} — ${extractStepHeading(step1Prompt)}`}
								disabled={
									submitting ||
									(recordingStep !== 1 &&
										(recordingStep === 2 ||
											(mode === "enroll" && !consentAccepted)))
								}
								onClick={() => void handleToggleRecord(1)}
							>
								{recordingStep === 1 ? (
									<>
										<Square aria-hidden="true" className="size-3.5" />
										{t("ui.common.speech.speak_control.stop")}
									</>
								) : (
									<>
										<Mic aria-hidden="true" className="size-3.5" />
										{t("ui.chat.composer.start_recording")}
									</>
								)}
							</Button>
							{recordingStep === 1 && (
								<span className="text-meta tabular-nums text-ink-muted">
									{t("ui.settings.speech.voice_lock.modal_status", {
										status: "recording",
										seconds: formatSeconds(elapsedMs),
									})}
								</span>
							)}
							{recordingStep !== 1 && step1Clip && (
								<span className="flex items-center gap-1 text-meta tabular-nums text-success">
									<Check aria-hidden="true" className="size-3.5" />
									{t("ui.settings.speech.voice_lock.modal_status", {
										status: "recorded",
										seconds: formatSeconds(step1Clip.durationMs),
									})}
								</span>
							)}
						</div>
					</section>

					{mode === "enroll" && (
						<section className="flex flex-col gap-2 rounded-md border border-hairline p-3">
							<p className="text-body-sm text-ink">{step2Prompt}</p>
							<div className="flex items-center gap-3">
								<Button
									type="button"
									variant={recordingStep === 2 ? "danger" : "secondary"}
									size="sm"
									data-voice-lock-record-step2=""
									aria-label={`${step2ActionLabel} — ${extractStepHeading(step2Prompt)}`}
									disabled={
										submitting ||
										(recordingStep !== 2 &&
											(recordingStep === 1 ||
												!consentAccepted ||
												step1Clip === null))
									}
									onClick={() => void handleToggleRecord(2)}
								>
									{recordingStep === 2 ? (
										<>
											<Square aria-hidden="true" className="size-3.5" />
											{t("ui.common.speech.speak_control.stop")}
										</>
									) : (
										<>
											<Mic aria-hidden="true" className="size-3.5" />
											{t("ui.chat.composer.start_recording")}
										</>
									)}
								</Button>
								{recordingStep === 2 && (
									<span className="text-meta tabular-nums text-ink-muted">
										{t("ui.settings.speech.voice_lock.modal_status", {
											status: "recording",
											seconds: formatSeconds(elapsedMs),
										})}
									</span>
								)}
								{recordingStep !== 2 && step2Clip && (
									<span className="flex items-center gap-1 text-meta tabular-nums text-success">
										<Check aria-hidden="true" className="size-3.5" />
										{t("ui.settings.speech.voice_lock.modal_status", {
											status: "recorded",
											seconds: formatSeconds(step2Clip.durationMs),
										})}
									</span>
								)}
							</div>
						</section>
					)}
				</div>

				{errorMessage && (
					<Alert
						variant="warning"
						role="alert"
						className="shrink-0"
						data-voice-lock-error={errorCode ?? "unknown"}
					>
						{errorMessage}
					</Alert>
				)}

				<DialogFooter className="shrink-0">
					<Button
						type="button"
						variant="secondary"
						disabled={submitting}
						onClick={() => handleDialogOpenChange(false)}
					>
						{t("ui.common.actions.cancel")}
					</Button>
					<Button
						type="button"
						variant="primary"
						data-voice-lock-submit=""
						disabled={!canSubmit}
						onClick={() => void handleSubmit()}
					>
						{submitting ? (
							<>
								<Spinner />
								{t("ui.settings.speech.voice_lock.modal_status", {
									status: "saving",
									seconds: formatSeconds(0),
								})}
							</>
						) : (
							t("ui.settings.speech.voice_lock.save_voiceprint")
						)}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
};
