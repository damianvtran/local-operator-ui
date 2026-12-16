import {
	type BackendSetting,
	desktopResult,
} from "@shared/api/local-operator/desktop-api";
import { VoiceProfileApi } from "@shared/api/local-operator/speech-api";
import type {
	VoiceLockFailMode,
	VoiceLockMode,
	VoiceLockSensitivity,
	VoiceProfile,
	VoiceProfileTestResult,
} from "@shared/api/local-operator/types";
import { Spinner } from "@shared/components/common/spinner";
import { Alert, Button, Card, CardContent } from "@shared/components/ui";
import { setVoiceLockConfig } from "@shared/hooks/use-speech-to-text-manager";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	VOICE_LOCK_SETTING_KEYS,
	hasVoiceLockRegistrySettings,
	voiceLockConfigFromSettings,
	voiceLockFailureMessage,
} from "@shared/lib/voice-lock-dictation";
import {
	type VoiceClipRecorderHandle,
	startVoiceClipRecorder,
} from "@shared/lib/voice-lock-recorder";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Mic, ShieldCheck, Square, Trash2 } from "lucide-react";
import {
	type FC,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	VoiceLockCalibrationModal,
	resolveEnrollmentErrorCode,
} from "./voice-lock-calibration-modal";

export const voiceLockKeys = {
	profiles: ["voice-lock", "profiles"] as const,
};

const MODES: readonly VoiceLockMode[] = ["off", "first_speaker", "voiceprint"];
const SENSITIVITIES: readonly VoiceLockSensitivity[] = [
	"relaxed",
	"standard",
	"strict",
];
const MAX_SAMPLES_PER_PROFILE = 4;
const TEST_MIC_MAX_MS = 5000;

function formatCalibrationDate(iso: string | undefined): string {
	if (!iso) return "—";
	const parsed = new Date(iso);
	if (Number.isNaN(parsed.getTime())) return iso;
	return parsed.toLocaleDateString();
}

function resolveActiveProfile(
	profiles: readonly VoiceProfile[],
	configuredId: string,
): VoiceProfile | null {
	if (profiles.length === 0) return null;
	if (configuredId && configuredId !== "default") {
		const exact = profiles.find((p) => p.id === configuredId);
		if (exact) return exact;
	}
	return profiles.find((p) => p.is_default) ?? profiles[0] ?? null;
}

export type VoiceLockCardProps = {
	settings: readonly BackendSetting[];
	hasRadientSession: boolean;
	onSettingsChanged: () => Promise<unknown>;
};

/**
 * Dedicated Settings → Speech card for Radient Voice Lock Stage A (RFC §10.2).
 *
 * Kept strictly separate from `speech-settings-model.ts`'s 7 TTS voicing rows
 * (no `data-setting-key` rows here), reading and writing `stt.voice_lock.*`
 * through the same daemon settings registry (`settings.edit`).
 */
export const VoiceLockCard: FC<VoiceLockCardProps> = ({
	settings,
	hasRadientSession,
	onSettingsChanged,
}) => {
	useI18nLocale();
	const queryClient = useQueryClient();
	const modeGroupId = useId();
	const failModeGroupId = useId();

	const hasRegistrySettings = useMemo(
		() => hasVoiceLockRegistrySettings(settings),
		[settings],
	);
	const config = useMemo(
		() => voiceLockConfigFromSettings(settings),
		[settings],
	);

	// Keep the live dictation cache synchronized with the daemon registry.
	useEffect(() => {
		setVoiceLockConfig(config);
	}, [config]);

	const profilesQuery = useQuery({
		queryKey: voiceLockKeys.profiles,
		queryFn: () => VoiceProfileApi.listVoiceProfiles(),
		enabled:
			hasRadientSession &&
			(hasRegistrySettings || config.mode === "voiceprint"),
		retry: false,
		staleTime: 15_000,
	});

	const profiles = profilesQuery.data ?? [];
	const activeProfile = useMemo(
		() => resolveActiveProfile(profiles, config.profileId),
		[profiles, config.profileId],
	);

	const [saving, setSaving] = useState(false);
	const [cardError, setCardError] = useState<string | null>(null);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [modalMode, setModalMode] = useState<"enroll" | "add-sample" | null>(
		null,
	);

	// Live Test Mic state
	const testRecorderRef = useRef<VoiceClipRecorderHandle | null>(null);
	const [testRecording, setTestRecording] = useState(false);
	const [testElapsedMs, setTestElapsedMs] = useState(0);
	const [testSubmitting, setTestSubmitting] = useState(false);
	const [testResult, setTestResult] = useState<VoiceProfileTestResult | null>(
		null,
	);

	const cancelTestRecording = useCallback(() => {
		const active = testRecorderRef.current;
		testRecorderRef.current = null;
		active?.cancel();
		setTestRecording(false);
		setTestElapsedMs(0);
	}, []);

	useEffect(() => () => cancelTestRecording(), [cancelTestRecording]);

	const writeSetting = async (key: string, value: string) => {
		setSaving(true);
		setCardError(null);
		try {
			await desktopResult({ op: "settings.edit", key, value });
			await onSettingsChanged();
		} catch (error) {
			setCardError(
				voiceLockFailureMessage(error) ??
					(error instanceof Error && error.message
						? error.message
						: t(
								"ui.settings.speech.speech_section.the_setting_could_not_be_saved",
							)),
			);
			throw error;
		} finally {
			setSaving(false);
		}
	};

	const handleModeChange = async (next: VoiceLockMode) => {
		if (saving || next === config.mode) return;
		setVoiceLockConfig({ mode: next });
		try {
			await writeSetting(VOICE_LOCK_SETTING_KEYS.mode, next);
			// Contextual zero-nag calibration when enabling My Voice Only with no profile yet.
			if (next === "voiceprint" && !activeProfile && hasRadientSession) {
				setModalMode("enroll");
			}
		} catch {
			setVoiceLockConfig({ mode: config.mode });
		}
	};

	const handleSensitivityChange = async (next: VoiceLockSensitivity) => {
		if (saving || next === config.sensitivity) return;
		setVoiceLockConfig({ sensitivity: next });
		try {
			await writeSetting(VOICE_LOCK_SETTING_KEYS.sensitivity, next);
			if (activeProfile) {
				await VoiceProfileApi.updateVoiceProfile(activeProfile.id, {
					sensitivity: next,
				});
				await queryClient.invalidateQueries({
					queryKey: voiceLockKeys.profiles,
				});
			}
		} catch (error) {
			setVoiceLockConfig({ sensitivity: config.sensitivity });
			setCardError(
				voiceLockFailureMessage(error) ??
					(error instanceof Error && error.message
						? error.message
						: t(
								"ui.settings.speech.speech_section.the_setting_could_not_be_saved",
							)),
			);
		}
	};

	const handleFailModeChange = async (next: VoiceLockFailMode) => {
		if (saving || next === config.failMode) return;
		setVoiceLockConfig({ failMode: next });
		try {
			await writeSetting(VOICE_LOCK_SETTING_KEYS.failMode, next);
		} catch {
			setVoiceLockConfig({ failMode: config.failMode });
		}
	};

	const handleDeleteProfile = async () => {
		if (!activeProfile || deleting) return;
		setDeleting(true);
		setCardError(null);
		try {
			await VoiceProfileApi.deleteVoiceProfile(activeProfile.id);
			setConfirmDelete(false);
			setTestResult(null);
			await queryClient.invalidateQueries({ queryKey: voiceLockKeys.profiles });
		} catch (error) {
			setCardError(
				voiceLockFailureMessage(error) ??
					(error instanceof Error && error.message
						? error.message
						: t("ui.settings.speech.voice_lock.enrollment_error", {
								code: "unknown",
							})),
			);
		} finally {
			setDeleting(false);
		}
	};

	const runMicTest = async (profile: VoiceProfile, file: File) => {
		setTestSubmitting(true);
		setCardError(null);
		try {
			const res = await VoiceProfileApi.testVoiceProfile(
				profile.id,
				file,
				config.sensitivity,
			);
			setTestResult(res);
		} catch (error) {
			const code = resolveEnrollmentErrorCode(error);
			setCardError(
				voiceLockFailureMessage(error) ??
					t("ui.settings.speech.voice_lock.enrollment_error", { code }),
			);
		} finally {
			setTestSubmitting(false);
		}
	};

	const handleToggleTestMic = async () => {
		if (!activeProfile || testSubmitting) return;
		setCardError(null);
		if (testRecording && testRecorderRef.current) {
			const active = testRecorderRef.current;
			testRecorderRef.current = null;
			setTestRecording(false);
			setTestElapsedMs(0);
			try {
				const clip = await active.stop();
				await runMicTest(activeProfile, clip.file);
			} catch (error) {
				setCardError(
					error instanceof Error && error.message
						? error.message
						: t("ui.settings.speech.voice_lock.enrollment_error", {
								code: "unknown",
							}),
				);
			}
			return;
		}

		setTestResult(null);
		setTestRecording(true);
		setTestElapsedMs(0);
		try {
			const handle = await startVoiceClipRecorder({
				maxDurationMs: TEST_MIC_MAX_MS,
				fileBaseName: "voice-lock-test",
				onTick: (ms) => setTestElapsedMs(ms),
				onAutoStop: (clip) => {
					testRecorderRef.current = null;
					setTestRecording(false);
					setTestElapsedMs(0);
					void runMicTest(activeProfile, clip.file);
				},
			});
			testRecorderRef.current = handle;
		} catch (error) {
			setTestRecording(false);
			setTestElapsedMs(0);
			setCardError(
				error instanceof Error && error.message
					? error.message
					: t("ui.settings.speech.voice_lock.enrollment_error", {
							code: "unknown",
						}),
			);
		}
	};

	const handleCalibrationSuccess = async (profile: VoiceProfile) => {
		setTestResult(null);
		await queryClient.invalidateQueries({ queryKey: voiceLockKeys.profiles });
		if (hasRegistrySettings) {
			try {
				await desktopResult({
					op: "settings.edit",
					key: VOICE_LOCK_SETTING_KEYS.profileId,
					value: profile.id,
				});
				setVoiceLockConfig({ profileId: profile.id });
				await onSettingsChanged();
			} catch {
				// Profile is enrolled; settings refresh can catch up on next edit.
			}
		}
	};

	const scorePct = testResult
		? Math.max(0, Math.min(100, Math.round(testResult.score * 100)))
		: 0;
	const thresholdPct = testResult
		? Math.max(0, Math.min(100, Math.round(testResult.threshold * 100)))
		: 0;

	return (
		<Card data-voice-lock-card="" className="border-hairline bg-surface">
			<CardContent className="flex flex-col gap-5 p-4">
				<div className="flex items-start gap-2.5">
					<ShieldCheck
						aria-hidden="true"
						className="mt-0.5 size-4 shrink-0 text-ink-muted"
					/>
					<div className="flex flex-col gap-1">
						<h3 className="font-medium text-body text-ink">
							{t("ui.settings.speech.voice_lock.title")}
						</h3>
						<p className="text-meta text-ink-dim">
							{t("ui.settings.speech.voice_lock.description")}
						</p>
					</div>
				</div>

				{/* Mode selector */}
				<fieldset className="flex flex-col gap-2 border-0 p-0">
					<legend className="mb-1 font-medium text-body-sm text-ink">
						{t("ui.settings.speech.voice_lock.mode_label")}
					</legend>
					{MODES.map((mode) => (
						<label
							key={mode}
							data-voice-lock-mode-option={mode}
							className="flex cursor-pointer items-center gap-2 text-body-sm text-ink"
						>
							<input
								type="radio"
								name={modeGroupId}
								value={mode}
								checked={config.mode === mode}
								disabled={saving}
								onChange={() => void handleModeChange(mode)}
							/>
							<span>
								{t("ui.settings.speech.voice_lock.mode_option", { mode })}
							</span>
						</label>
					))}
				</fieldset>

				{/* Sensitivity preset selector */}
				<fieldset className="flex flex-col gap-2 border-0 p-0">
					<legend className="mb-1 font-medium text-body-sm text-ink">
						{t("ui.settings.speech.voice_lock.sensitivity_label")}
					</legend>
					<div className="flex flex-wrap gap-2">
						{SENSITIVITIES.map((preset) => (
							<Button
								key={preset}
								type="button"
								size="sm"
								variant={
									config.sensitivity === preset ? "primary" : "secondary"
								}
								data-voice-lock-sensitivity={preset}
								aria-pressed={config.sensitivity === preset}
								disabled={saving}
								onClick={() => void handleSensitivityChange(preset)}
							>
								{t("ui.settings.speech.voice_lock.sensitivity_option", {
									preset,
								})}
							</Button>
						))}
					</div>
				</fieldset>

				{/* Fail-mode toggle */}
				<fieldset className="flex flex-col gap-2 border-0 p-0">
					<legend className="mb-1 font-medium text-body-sm text-ink">
						{t("ui.settings.speech.voice_lock.fail_mode_label")}
					</legend>
					<label
						data-voice-lock-fail-mode="closed"
						className="flex cursor-pointer items-center gap-2 text-body-sm text-ink"
					>
						<input
							type="radio"
							name={failModeGroupId}
							value="closed"
							checked={config.failMode === "closed"}
							disabled={saving}
							onChange={() => void handleFailModeChange("closed")}
						/>
						<span>{t("ui.settings.speech.voice_lock.fail_mode_closed")}</span>
					</label>
					<label
						data-voice-lock-fail-mode="degraded_passthrough"
						className="flex cursor-pointer items-center gap-2 text-body-sm text-ink"
					>
						<input
							type="radio"
							name={failModeGroupId}
							value="degraded_passthrough"
							checked={config.failMode === "degraded_passthrough"}
							disabled={saving}
							onChange={() => void handleFailModeChange("degraded_passthrough")}
						/>
						<span>
							{t("ui.settings.speech.voice_lock.fail_mode_passthrough")}
						</span>
					</label>
				</fieldset>

				{/* Active profile summary & actions */}
				<div
					data-voice-lock-profile=""
					className="flex flex-col gap-3 rounded-md border border-hairline bg-sunken p-3"
				>
					{activeProfile ? (
						<>
							<p className="text-body-sm text-ink">
								{t("ui.settings.speech.voice_lock.profile_summary", {
									label: activeProfile.label,
									samples: activeProfile.vector_count,
									date: formatCalibrationDate(
										activeProfile.updated_at || activeProfile.created_at,
									),
								})}
							</p>
							<div className="flex flex-wrap items-center gap-2">
								<Button
									type="button"
									variant="secondary"
									size="sm"
									data-voice-lock-add-sample=""
									disabled={
										activeProfile.vector_count >= MAX_SAMPLES_PER_PROFILE ||
										deleting
									}
									onClick={() => setModalMode("add-sample")}
								>
									{t("ui.settings.speech.voice_lock.add_sample")}
								</Button>
								<Button
									type="button"
									variant="secondary"
									size="sm"
									data-voice-lock-recalibrate=""
									disabled={deleting}
									onClick={() => setModalMode("enroll")}
								>
									{t("ui.settings.speech.voice_lock.recalibrate")}
								</Button>
								{!confirmDelete ? (
									<Button
										type="button"
										variant="ghost"
										size="sm"
										data-voice-lock-delete=""
										disabled={deleting}
										onClick={() => setConfirmDelete(true)}
									>
										<Trash2 aria-hidden="true" className="size-3.5" />
										{t("ui.settings.speech.voice_lock.delete_profile")}
									</Button>
								) : (
									<div className="flex items-center gap-1.5">
										<Button
											type="button"
											variant="danger"
											size="sm"
											data-voice-lock-confirm-delete=""
											disabled={deleting}
											onClick={() => void handleDeleteProfile()}
										>
											{t("ui.common.actions.confirmation_modal.confirm")}
										</Button>
										<Button
											type="button"
											variant="ghost"
											size="sm"
											disabled={deleting}
											onClick={() => setConfirmDelete(false)}
										>
											{t("ui.common.actions.cancel")}
										</Button>
									</div>
								)}
							</div>

							{/* Live Test Mic panel */}
							<div
								data-voice-lock-test-panel=""
								className="flex flex-col gap-2 border-hairline border-t pt-3"
							>
								<div className="flex items-center gap-3">
									<Button
										type="button"
										variant={testRecording ? "danger" : "secondary"}
										size="sm"
										data-voice-lock-test-mic=""
										disabled={testSubmitting || deleting}
										onClick={() => void handleToggleTestMic()}
									>
										{testRecording ? (
											<>
												<Square aria-hidden="true" className="size-3.5" />
												{t("ui.common.speech.speak_control.stop")}
											</>
										) : (
											<>
												<Mic aria-hidden="true" className="size-3.5" />
												{t("ui.settings.speech.voice_lock.test_mic")}
											</>
										)}
									</Button>
									{testRecording && (
										<span className="text-meta tabular-nums text-ink-muted">
											{t("ui.settings.speech.voice_lock.modal_status", {
												status: "recording",
												seconds: (testElapsedMs / 1000).toFixed(1),
											})}
										</span>
									)}
									{testSubmitting && (
										<span className="flex items-center gap-1.5 text-meta text-ink-muted">
											<Spinner />
											{t("ui.settings.speech.voice_lock.modal_status", {
												status: "testing",
												seconds: "0.0",
											})}
										</span>
									)}
								</div>

								{testResult && (
									<div
										data-voice-lock-test-result={
											testResult.matched ? "matched" : "ignored"
										}
										className="flex flex-col gap-1.5"
									>
										<div
											role="meter"
											aria-label={t("ui.settings.speech.voice_lock.test_mic")}
											aria-valuemin={0}
											aria-valuemax={100}
											aria-valuenow={scorePct}
											data-voice-lock-match-bar=""
											className="relative h-2 w-full overflow-hidden rounded-full bg-elevated"
										>
											<div
												className={cn(
													"h-full transition-all",
													testResult.matched ? "bg-success" : "bg-ink-dim",
												)}
												style={{ width: `${scorePct}%` }}
											/>
											<div
												aria-hidden="true"
												className="absolute inset-y-0 w-0.5 bg-ink"
												style={{ left: `${thresholdPct}%` }}
											/>
										</div>
										<p
											className={cn(
												"text-meta tabular-nums",
												testResult.matched ? "text-success" : "text-ink-muted",
											)}
										>
											{t("ui.settings.speech.voice_lock.test_result", {
												verdict: testResult.matched ? "matched" : "ignored",
												score: testResult.score.toFixed(2),
												threshold: testResult.threshold.toFixed(2),
												snr: testResult.snr_db.toFixed(1),
											})}
										</p>
									</div>
								)}
							</div>
						</>
					) : (
						<div className="flex flex-wrap items-center justify-between gap-2">
							<span className="text-body-sm text-ink-muted">
								{t("ui.settings.speech.voice_lock.no_profile")}
							</span>
							<Button
								type="button"
								variant="secondary"
								size="sm"
								data-voice-lock-calibrate=""
								onClick={() => setModalMode("enroll")}
							>
								<Mic aria-hidden="true" className="size-3.5" />
								{t("ui.settings.speech.voice_lock.calibrate")}
							</Button>
						</div>
					)}
				</div>

				{cardError && (
					<Alert variant="warning" role="alert">
						{cardError}
					</Alert>
				)}

				<VoiceLockCalibrationModal
					open={modalMode !== null}
					mode={modalMode ?? "enroll"}
					profileId={activeProfile?.id}
					defaultSensitivity={config.sensitivity}
					onOpenChange={(nextOpen) => {
						if (!nextOpen) setModalMode(null);
					}}
					onSuccess={(profile) => {
						void handleCalibrationSuccess(profile);
					}}
				/>
			</CardContent>
		</Card>
	);
};
