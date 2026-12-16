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
import {
	getVoiceLockConfig,
	setVoiceLockConfig,
} from "@shared/hooks/use-speech-to-text-manager";
import { formatDate, formatNumber, t } from "@shared/i18n";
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
	isVoiceClipCancelledError,
	startVoiceClipRecorder,
} from "@shared/lib/voice-lock-recorder";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Mic, ShieldCheck, Square, Trash2 } from "lucide-react";
import {
	type FC,
	type KeyboardEvent,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import type {
	ComputerCompanionStatus,
	ComputerVoiceSampleRequest,
	ComputerVoiceSampleResponse,
} from "../../../../../shared/computer-use";
import {
	VoiceLockCalibrationModal,
	resolveEnrollmentErrorCode,
} from "./voice-lock-calibration-modal";

type ComputerVoiceSampleBridge = {
	getStatus?: () => Promise<ComputerCompanionStatus>;
	status?: () => Promise<ComputerCompanionStatus>;
	onStatusChanged?: (
		cb: (status: ComputerCompanionStatus) => void,
	) => () => void;
	onStatus?: (cb: (status: ComputerCompanionStatus) => void) => () => void;
	voiceSample?: (
		req: ComputerVoiceSampleRequest,
	) => Promise<ComputerVoiceSampleResponse>;
};

const COMPUTER_SAMPLE_MAX_MS = 10_000;
const WRAPPING_ACTION_BUTTON_CLASS =
	"h-auto min-h-7 max-w-full whitespace-normal py-1 text-left";

function getComputerBridge(): ComputerVoiceSampleBridge | undefined {
	if (typeof window === "undefined") return undefined;
	return (window as { api?: { computer?: ComputerVoiceSampleBridge } }).api
		?.computer;
}

function base64WavToFile(audioB64: string, fileName: string): File {
	const binary = atob(audioB64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) {
		bytes[i] = binary.charCodeAt(i);
	}
	return new File([bytes], fileName, { type: "audio/wav" });
}

export const voiceLockKeys = {
	profiles: ["voice-lock", "profiles"] as const,
};

const MODES: readonly VoiceLockMode[] = ["off", "first_speaker", "voiceprint"];
const SENSITIVITIES: readonly VoiceLockSensitivity[] = [
	"relaxed",
	"standard",
	"strict",
];
const DEFAULT_MAX_SAMPLES_PER_PROFILE = 4;
const TEST_MIC_MAX_MS = 5000;

function formatCalibrationDate(iso: string | undefined): string {
	if (!iso) return "—";
	const parsed = new Date(iso);
	if (Number.isNaN(parsed.getTime())) return iso;
	return formatDate(parsed, {
		year: "numeric",
		month: "numeric",
		day: "numeric",
	});
}

function formatSeconds(ms: number): string {
	return formatNumber(ms / 1000, {
		minimumFractionDigits: 1,
		maximumFractionDigits: 1,
	});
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
	const registryDisabled = !hasRegistrySettings;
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
	const [maxSamplesPerProfile, setMaxSamplesPerProfile] = useState(
		DEFAULT_MAX_SAMPLES_PER_PROFILE,
	);

	// Focus management refs (D8)
	const deleteTriggerRef = useRef<HTMLButtonElement | null>(null);
	const cancelDeleteRef = useRef<HTMLButtonElement | null>(null);
	const modalTriggerRef = useRef<HTMLElement | null>(null);
	const restoreDeleteFocusRef = useRef(false);

	// Live Test Mic state + abort/attempt tracking (D1/M2/D6)
	const mountedRef = useRef(true);
	const testRecorderRef = useRef<VoiceClipRecorderHandle | null>(null);
	const testAbortRef = useRef<AbortController | null>(null);
	const testAttemptIdRef = useRef(0);
	const [testRecording, setTestRecording] = useState(false);
	const [testElapsedMs, setTestElapsedMs] = useState(0);
	const [testMicLevel, setTestMicLevel] = useState(0);
	const [testSubmitting, setTestSubmitting] = useState(false);
	const [testResult, setTestResult] = useState<VoiceProfileTestResult | null>(
		null,
	);

	// Native Computer.app CoreAudio (AUVoiceIO) 1-click mic sample state
	const [computerStatus, setComputerStatus] =
		useState<ComputerCompanionStatus | null>(null);
	const computerSampleAttemptIdRef = useRef(0);
	const computerSampleIdRef = useRef<string | null>(null);
	const computerSampleTargetProfileIdRef = useRef<string | null>(null);
	const computerSampleTimerRef = useRef<ReturnType<typeof setInterval> | null>(
		null,
	);
	const computerSampleStartedAtRef = useRef(0);
	const [computerSampleRecording, setComputerSampleRecording] = useState(false);
	const [computerSampleElapsedMs, setComputerSampleElapsedMs] = useState(0);
	const [computerSampleSubmitting, setComputerSampleSubmitting] =
		useState(false);

	const clearComputerSampleTimer = useCallback(() => {
		if (computerSampleTimerRef.current !== null) {
			clearInterval(computerSampleTimerRef.current);
			computerSampleTimerRef.current = null;
		}
	}, []);

	const cancelComputerSample = useCallback(() => {
		computerSampleAttemptIdRef.current += 1;
		computerSampleTargetProfileIdRef.current = null;
		clearComputerSampleTimer();
		const activeId = computerSampleIdRef.current;
		computerSampleIdRef.current = null;
		if (activeId) {
			void getComputerBridge()
				?.voiceSample?.({ action: "cancel", sampleId: activeId })
				.catch(() => {});
		}
		if (mountedRef.current) {
			setComputerSampleRecording(false);
			setComputerSampleElapsedMs(0);
			setComputerSampleSubmitting(false);
		}
	}, [clearComputerSampleTimer]);

	const cancelTestRecording = useCallback(() => {
		testAttemptIdRef.current += 1;
		const pendingAbort = testAbortRef.current;
		testAbortRef.current = null;
		pendingAbort?.abort();
		const active = testRecorderRef.current;
		testRecorderRef.current = null;
		active?.cancel();
		if (mountedRef.current) {
			setTestRecording(false);
			setTestElapsedMs(0);
			setTestMicLevel(0);
		}
	}, []);

	useEffect(() => {
		const api = getComputerBridge();
		if (!api) return;
		let active = true;
		const fetchStatus = api.getStatus ?? api.status;
		if (typeof fetchStatus === "function") {
			void fetchStatus()
				.then((next) => {
					if (active && next && typeof next === "object") {
						setComputerStatus(next);
					}
				})
				.catch(() => {});
		}
		const subscribe = api.onStatusChanged ?? api.onStatus;
		const unsub =
			typeof subscribe === "function"
				? subscribe((next) => {
						if (active && next && typeof next === "object") {
							setComputerStatus(next);
						}
					})
				: undefined;
		return () => {
			active = false;
			unsub?.();
		};
	}, []);

	const computerSampleAvailable = Boolean(
		computerStatus?.running &&
			Array.isArray(computerStatus.capabilities) &&
			computerStatus.capabilities.includes("voice_sample") &&
			getComputerBridge()?.voiceSample,
	);
	const activeProfileId = activeProfile?.id ?? null;

	// Cancel any active or pending Computer.app sample capture automatically on
	// sign-out, profile deletion/switch, or companion disconnect / capability loss
	// so the native mic indicator closes and no orphaned recording hint lingers.
	useEffect(() => {
		const targetProfileId = computerSampleTargetProfileIdRef.current;
		if (targetProfileId === null) return;
		if (
			!hasRadientSession ||
			!computerSampleAvailable ||
			activeProfileId !== targetProfileId
		) {
			cancelComputerSample();
		}
	}, [
		hasRadientSession,
		activeProfileId,
		computerSampleAvailable,
		cancelComputerSample,
	]);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			cancelTestRecording();
			cancelComputerSample();
		};
	}, [cancelTestRecording, cancelComputerSample]);

	// Move focus to the safe Cancel action when entering Delete confirmation,
	// and restore focus to Delete trigger when leaving via Cancel / Escape (D8).
	useEffect(() => {
		if (confirmDelete) {
			cancelDeleteRef.current?.focus();
			return;
		}
		if (restoreDeleteFocusRef.current) {
			restoreDeleteFocusRef.current = false;
			deleteTriggerRef.current?.focus();
		}
	}, [confirmDelete]);

	const openModal = useCallback((nextMode: "enroll" | "add-sample") => {
		if (computerSampleTargetProfileIdRef.current !== null) return;
		modalTriggerRef.current =
			typeof document !== "undefined" &&
			document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
		setModalMode(nextMode);
	}, []);

	const handleModalOpenChange = useCallback((nextOpen: boolean) => {
		if (!nextOpen) {
			setModalMode(null);
			const trigger = modalTriggerRef.current;
			modalTriggerRef.current = null;
			if (trigger) {
				const restore = () => {
					if (
						typeof document !== "undefined" &&
						trigger.isConnected &&
						(!document.activeElement ||
							document.activeElement === document.body)
					) {
						trigger.focus();
					}
				};
				if (typeof window !== "undefined" && window.requestAnimationFrame) {
					window.requestAnimationFrame(restore);
				} else {
					setTimeout(restore, 0);
				}
			}
		}
	}, []);

	const persistSetting = async (key: string, value: string) => {
		await desktopResult({ op: "settings.edit", key, value });
		await onSettingsChanged();
	};

	const writeSetting = async (key: string, value: string) => {
		setSaving(true);
		setCardError(null);
		try {
			await persistSetting(key, value);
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
		if (saving || registryDisabled || next === config.mode) return;
		if (next === "voiceprint" && !hasRadientSession) return;
		const previous = config.mode;
		const trigger =
			typeof document !== "undefined" &&
			document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
		setVoiceLockConfig({ mode: next });
		try {
			await writeSetting(VOICE_LOCK_SETTING_KEYS.mode, next);
			// Contextual zero-nag calibration when enabling My Voice Only with a
			// verified empty profile list (never while profilesQuery is still pending).
			if (
				next === "voiceprint" &&
				hasRadientSession &&
				!profilesQuery.isPending &&
				!profilesQuery.isError &&
				!activeProfile
			) {
				modalTriggerRef.current = trigger;
				setModalMode("enroll");
			}
		} catch {
			setVoiceLockConfig({ mode: previous });
		}
	};

	const handleSensitivityChange = async (next: VoiceLockSensitivity) => {
		if (saving || registryDisabled || next === config.sensitivity) return;
		const previous = config.sensitivity;
		setSaving(true);
		setCardError(null);
		setVoiceLockConfig({ sensitivity: next });
		let settingPersisted = false;
		try {
			await persistSetting(VOICE_LOCK_SETTING_KEYS.sensitivity, next);
			settingPersisted = true;
			if (activeProfile && hasRadientSession) {
				await VoiceProfileApi.updateVoiceProfile(activeProfile.id, {
					sensitivity: next,
				});
				await queryClient.invalidateQueries({
					queryKey: voiceLockKeys.profiles,
				});
			}
		} catch (error) {
			if (settingPersisted) {
				try {
					await persistSetting(VOICE_LOCK_SETTING_KEYS.sensitivity, previous);
				} catch {
					// Best-effort rollback of daemon registry setting.
				}
			}
			setVoiceLockConfig({ sensitivity: previous });
			setCardError(
				voiceLockFailureMessage(error) ??
					(error instanceof Error && error.message
						? error.message
						: t(
								"ui.settings.speech.speech_section.the_setting_could_not_be_saved",
							)),
			);
		} finally {
			setSaving(false);
		}
	};

	const handleFailModeChange = async (next: VoiceLockFailMode) => {
		if (saving || registryDisabled || next === config.failMode) return;
		const previous = config.failMode;
		setVoiceLockConfig({ failMode: next });
		try {
			await writeSetting(VOICE_LOCK_SETTING_KEYS.failMode, next);
		} catch {
			setVoiceLockConfig({ failMode: previous });
		}
	};

	const handleDeleteProfile = async () => {
		if (!activeProfile || deleting) return;
		const deletedId = activeProfile.id;
		cancelTestRecording();
		cancelComputerSample();
		setDeleting(true);
		setCardError(null);
		try {
			await VoiceProfileApi.deleteVoiceProfile(deletedId);
			setConfirmDelete(false);
			setTestResult(null);
			// Clear dangling stt.voice_lock.profile_id when deleting the active profile (M4).
			if (
				hasRegistrySettings &&
				(config.profileId === deletedId ||
					getVoiceLockConfig().profileId === deletedId ||
					config.profileId !== "default")
			) {
				try {
					await persistSetting(VOICE_LOCK_SETTING_KEYS.profileId, "default");
					setVoiceLockConfig({ profileId: "default" });
				} catch {
					// Profile deletion already succeeded; next settings sync will reconcile.
				}
			}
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
			if (mountedRef.current) {
				setDeleting(false);
			}
		}
	};

	const handleDeleteConfirmKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			restoreDeleteFocusRef.current = true;
			setConfirmDelete(false);
		}
	};

	const runMicTest = async (
		profile: VoiceProfile,
		file: File,
		attemptId: number,
	) => {
		if (testAttemptIdRef.current !== attemptId || !mountedRef.current) return;
		setTestSubmitting(true);
		setCardError(null);
		try {
			const res = await VoiceProfileApi.testVoiceProfile(
				profile.id,
				file,
				config.sensitivity,
			);
			if (testAttemptIdRef.current !== attemptId || !mountedRef.current) return;
			setTestResult(res);
		} catch (error) {
			if (testAttemptIdRef.current !== attemptId || !mountedRef.current) return;
			const code = resolveEnrollmentErrorCode(error);
			setCardError(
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
			if (testAttemptIdRef.current === attemptId && mountedRef.current) {
				setTestSubmitting(false);
			}
		}
	};

	const handleToggleTestMic = async () => {
		if (
			!activeProfile ||
			!hasRadientSession ||
			testSubmitting ||
			deleting ||
			computerSampleRecording ||
			computerSampleSubmitting
		)
			return;
		cancelComputerSample();
		setCardError(null);
		if (testRecording) {
			if (!testRecorderRef.current) {
				// Clicking Stop while getUserMedia is still pending cancels acquisition (D1/M2).
				cancelTestRecording();
				return;
			}
			const attemptId = testAttemptIdRef.current;
			const active = testRecorderRef.current;
			testRecorderRef.current = null;
			testAbortRef.current = null;
			setTestRecording(false);
			setTestElapsedMs(0);
			setTestMicLevel(0);
			try {
				const clip = await active.stop();
				if (testAttemptIdRef.current !== attemptId || !mountedRef.current)
					return;
				await runMicTest(activeProfile, clip.file, attemptId);
			} catch (error) {
				if (
					testAttemptIdRef.current !== attemptId ||
					isVoiceClipCancelledError(error) ||
					!mountedRef.current
				) {
					return;
				}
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

		cancelTestRecording();
		const attemptId = testAttemptIdRef.current;
		const abortController = new AbortController();
		testAbortRef.current = abortController;
		setTestResult(null);
		setTestRecording(true);
		setTestElapsedMs(0);
		setTestMicLevel(0);
		try {
			const handle = await startVoiceClipRecorder({
				maxDurationMs: TEST_MIC_MAX_MS,
				fileBaseName: "voice-lock-test",
				signal: abortController.signal,
				onTick: (ms) => {
					if (testAttemptIdRef.current === attemptId && mountedRef.current) {
						setTestElapsedMs(ms);
					}
				},
				onLevel: (level) => {
					if (testAttemptIdRef.current === attemptId && mountedRef.current) {
						setTestMicLevel(level);
					}
				},
				onAutoStop: (clip) => {
					if (testAttemptIdRef.current !== attemptId || !mountedRef.current)
						return;
					testRecorderRef.current = null;
					testAbortRef.current = null;
					setTestRecording(false);
					setTestElapsedMs(0);
					setTestMicLevel(0);
					void runMicTest(activeProfile, clip.file, attemptId);
				},
			});
			if (
				testAttemptIdRef.current !== attemptId ||
				abortController.signal.aborted ||
				!mountedRef.current
			) {
				handle.cancel();
				return;
			}
			testRecorderRef.current = handle;
		} catch (error) {
			if (
				testAttemptIdRef.current !== attemptId ||
				isVoiceClipCancelledError(error) ||
				!mountedRef.current
			) {
				return;
			}
			testAbortRef.current = null;
			setTestRecording(false);
			setTestElapsedMs(0);
			setTestMicLevel(0);
			setCardError(
				error instanceof Error && error.message
					? error.message
					: t("ui.settings.speech.voice_lock.enrollment_error", {
							code: "unknown",
						}),
			);
		}
	};

	const stopAndUploadComputerSample = useCallback(
		async (profile: VoiceProfile, attemptId: number) => {
			clearComputerSampleTimer();
			const sampleId = computerSampleIdRef.current;
			computerSampleIdRef.current = null;
			if (
				computerSampleAttemptIdRef.current !== attemptId ||
				!mountedRef.current
			) {
				if (sampleId) {
					void getComputerBridge()
						?.voiceSample?.({ action: "cancel", sampleId })
						.catch(() => {});
				}
				return;
			}
			if (!sampleId) {
				// Startup is still pending (no sampleId yet): cancel so late start cancels
				// immediately instead of arming the auto-stop timer or uploading (R1/D1).
				cancelComputerSample();
				return;
			}
			setComputerSampleRecording(false);
			setComputerSampleElapsedMs(0);

			const api = getComputerBridge();
			if (!api?.voiceSample) {
				computerSampleTargetProfileIdRef.current = null;
				return;
			}
			setComputerSampleSubmitting(true);
			setCardError(null);
			try {
				const stopped = await api.voiceSample({
					action: "stop",
					sampleId,
				});
				if (
					computerSampleAttemptIdRef.current !== attemptId ||
					!mountedRef.current
				) {
					return;
				}
				if (!stopped.ok || !stopped.audioB64) {
					setCardError(
						stopped.errorCode === "permission_denied"
							? t("ui.settings.speech.voice_lock.computer_sample_permission")
							: (stopped.message ??
									t("ui.settings.speech.voice_lock.computer_sample_failed")),
					);
					return;
				}
				const wavFile = base64WavToFile(
					stopped.audioB64,
					"computer-app-sample.wav",
				);
				await VoiceProfileApi.addVoiceProfileSample(profile.id, wavFile);
				if (
					computerSampleAttemptIdRef.current !== attemptId ||
					!mountedRef.current
				) {
					return;
				}
				setTestResult(null);
				await queryClient.invalidateQueries({
					queryKey: voiceLockKeys.profiles,
				});
			} catch (error) {
				if (
					computerSampleAttemptIdRef.current !== attemptId ||
					!mountedRef.current
				) {
					return;
				}
				const code = resolveEnrollmentErrorCode(error);
				setCardError(
					voiceLockFailureMessage(error) ??
						(code !== "unknown"
							? t("ui.settings.speech.voice_lock.enrollment_error", { code })
							: error instanceof Error && error.message
								? error.message
								: t("ui.settings.speech.voice_lock.computer_sample_failed")),
				);
			} finally {
				if (
					computerSampleAttemptIdRef.current === attemptId &&
					mountedRef.current
				) {
					computerSampleTargetProfileIdRef.current = null;
					setComputerSampleSubmitting(false);
				}
			}
		},
		[cancelComputerSample, clearComputerSampleTimer, queryClient],
	);

	const handleToggleComputerSample = async () => {
		if (
			!activeProfile ||
			!hasRadientSession ||
			computerSampleSubmitting ||
			deleting
		) {
			return;
		}
		const api = getComputerBridge();
		if (!api?.voiceSample) return;
		setCardError(null);

		if (computerSampleRecording) {
			if (!computerSampleIdRef.current) {
				// Clicking Stop while voiceSample({ action: "start" }) is still pending
				// cancels startup immediately and causes the late start to send cancel (R1/D1).
				cancelComputerSample();
				return;
			}
			await stopAndUploadComputerSample(
				activeProfile,
				computerSampleAttemptIdRef.current,
			);
			return;
		}

		if (!computerSampleAvailable || testRecording || testSubmitting) return;

		cancelTestRecording();
		cancelComputerSample();
		const attemptId = computerSampleAttemptIdRef.current;
		computerSampleTargetProfileIdRef.current = activeProfile.id;
		setComputerSampleRecording(true);
		setComputerSampleElapsedMs(0);
		computerSampleStartedAtRef.current = Date.now();
		try {
			const started = await api.voiceSample({
				action: "start",
				maxDurationMs: COMPUTER_SAMPLE_MAX_MS,
			});
			if (
				computerSampleAttemptIdRef.current !== attemptId ||
				!mountedRef.current
			) {
				if (started.sampleId) {
					void api
						.voiceSample({ action: "cancel", sampleId: started.sampleId })
						.catch(() => {});
				}
				return;
			}
			if (!started.ok || !started.sampleId) {
				computerSampleTargetProfileIdRef.current = null;
				setComputerSampleRecording(false);
				setCardError(
					started.errorCode === "permission_denied"
						? t("ui.settings.speech.voice_lock.computer_sample_permission")
						: (started.message ??
								t("ui.settings.speech.voice_lock.computer_sample_failed")),
				);
				return;
			}
			computerSampleIdRef.current = started.sampleId;
			computerSampleStartedAtRef.current = Date.now();
			computerSampleTimerRef.current = setInterval(() => {
				if (
					computerSampleAttemptIdRef.current !== attemptId ||
					!mountedRef.current
				) {
					clearComputerSampleTimer();
					return;
				}
				const elapsed = Date.now() - computerSampleStartedAtRef.current;
				setComputerSampleElapsedMs(Math.min(elapsed, COMPUTER_SAMPLE_MAX_MS));
				if (elapsed >= COMPUTER_SAMPLE_MAX_MS) {
					void stopAndUploadComputerSample(activeProfile, attemptId);
				}
			}, 100);
		} catch (error) {
			if (
				computerSampleAttemptIdRef.current !== attemptId ||
				!mountedRef.current
			) {
				return;
			}
			computerSampleTargetProfileIdRef.current = null;
			setComputerSampleRecording(false);
			setComputerSampleElapsedMs(0);
			setCardError(
				voiceLockFailureMessage(error) ??
					(error instanceof Error && error.message
						? error.message
						: t("ui.settings.speech.voice_lock.computer_sample_failed")),
			);
		}
	};

	const computerSampleBusy =
		computerSampleRecording || computerSampleSubmitting;
	const canCaptureComputerSample = Boolean(
		activeProfile &&
			activeProfile.vector_count < maxSamplesPerProfile &&
			computerSampleAvailable,
	);
	const showComputerSampleControls =
		canCaptureComputerSample || (computerSampleBusy && computerSampleAvailable);

	const handleCalibrationSuccess = async (profile: VoiceProfile) => {
		setTestResult(null);
		await queryClient.invalidateQueries({ queryKey: voiceLockKeys.profiles });
		if (hasRegistrySettings) {
			try {
				await persistSetting(VOICE_LOCK_SETTING_KEYS.profileId, profile.id);
				setVoiceLockConfig({ profileId: profile.id });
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
	const liveLevelPct = Math.max(
		0,
		Math.min(100, Math.round(testMicLevel * 100)),
	);
	const profileQueryErrorMessage = profilesQuery.isError
		? (voiceLockFailureMessage(profilesQuery.error) ??
			(profilesQuery.error instanceof Error && profilesQuery.error.message
				? profilesQuery.error.message
				: t(
						"ui.settings.speech.speech_section.speech_settings_could_not_be_loaded",
					)))
		: null;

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

				{registryDisabled && (
					<Alert variant="warning" data-voice-lock-daemon-unsupported="">
						{t("ui.common.errors.desktop_backend_compatibility")}
					</Alert>
				)}

				{/* Mode selector */}
				<fieldset className="flex flex-col gap-2 border-0 p-0">
					<legend className="mb-1 font-medium text-body-sm text-ink">
						{t("ui.settings.speech.voice_lock.mode_label")}
					</legend>
					{MODES.map((mode) => {
						const modeDisabled =
							saving ||
							registryDisabled ||
							(mode === "voiceprint" && !hasRadientSession);
						return (
							<label
								key={mode}
								data-voice-lock-mode-option={mode}
								className={cn(
									"flex items-center gap-2 text-body-sm text-ink",
									modeDisabled
										? "cursor-not-allowed opacity-60"
										: "cursor-pointer",
								)}
							>
								<input
									type="radio"
									name={modeGroupId}
									value={mode}
									checked={config.mode === mode}
									disabled={modeDisabled}
									onChange={() => void handleModeChange(mode)}
								/>
								<span>
									{t("ui.settings.speech.voice_lock.mode_option", { mode })}
								</span>
							</label>
						);
					})}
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
								disabled={saving || registryDisabled}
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
						className={cn(
							"flex items-center gap-2 text-body-sm text-ink",
							saving || registryDisabled
								? "cursor-not-allowed opacity-60"
								: "cursor-pointer",
						)}
					>
						<input
							type="radio"
							name={failModeGroupId}
							value="closed"
							checked={config.failMode === "closed"}
							disabled={saving || registryDisabled}
							onChange={() => void handleFailModeChange("closed")}
						/>
						<span>{t("ui.settings.speech.voice_lock.fail_mode_closed")}</span>
					</label>
					<label
						data-voice-lock-fail-mode="degraded_passthrough"
						className={cn(
							"flex items-center gap-2 text-body-sm text-ink",
							saving || registryDisabled
								? "cursor-not-allowed opacity-60"
								: "cursor-pointer",
						)}
					>
						<input
							type="radio"
							name={failModeGroupId}
							value="degraded_passthrough"
							checked={config.failMode === "degraded_passthrough"}
							disabled={saving || registryDisabled}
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
					{!hasRadientSession ? (
						<div
							data-voice-lock-signed-out=""
							className="flex flex-wrap items-center justify-between gap-2"
						>
							<span className="text-body-sm text-ink-muted">
								{t("ui.common.speech.voice_lock.error_personal_auth")}
							</span>
							<Button
								type="button"
								variant="secondary"
								size="sm"
								data-voice-lock-calibrate=""
								disabled
							>
								<Mic aria-hidden="true" className="size-3.5" />
								{t("ui.settings.speech.voice_lock.calibrate")}
							</Button>
						</div>
					) : registryDisabled ? (
						<div className="flex flex-wrap items-center justify-between gap-2">
							<span className="text-body-sm text-ink-muted">
								{t("ui.common.errors.desktop_backend_compatibility")}
							</span>
							<Button
								type="button"
								variant="secondary"
								size="sm"
								data-voice-lock-calibrate=""
								disabled
							>
								<Mic aria-hidden="true" className="size-3.5" />
								{t("ui.settings.speech.voice_lock.calibrate")}
							</Button>
						</div>
					) : profilesQuery.isPending ? (
						<p
							data-voice-lock-profiles-loading=""
							className="flex items-center gap-2 text-body-sm text-ink-muted"
						>
							<Spinner />
							{t("ui.settings.navigation.settings_page.loading_settings")}
						</p>
					) : profilesQuery.isError ? (
						<div
							data-voice-lock-profiles-error=""
							className="flex flex-col gap-2"
						>
							<Alert variant="warning" role="alert">
								{profileQueryErrorMessage}
							</Alert>
							<div className="flex items-center justify-end">
								<Button
									type="button"
									variant="secondary"
									size="sm"
									data-voice-lock-profiles-retry=""
									onClick={() => void profilesQuery.refetch()}
								>
									{t("ui.common.actions.retry")}
								</Button>
							</div>
						</div>
					) : activeProfile ? (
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
									className={WRAPPING_ACTION_BUTTON_CLASS}
									data-voice-lock-add-sample=""
									disabled={
										activeProfile.vector_count >= maxSamplesPerProfile ||
										deleting ||
										computerSampleBusy
									}
									onClick={() => openModal("add-sample")}
								>
									{t("ui.settings.speech.voice_lock.add_sample")}
								</Button>
								{showComputerSampleControls && (
									<>
										<Button
											type="button"
											variant={computerSampleRecording ? "danger" : "secondary"}
											size="sm"
											className={WRAPPING_ACTION_BUTTON_CLASS}
											data-voice-lock-add-computer-sample=""
											disabled={
												computerSampleSubmitting ||
												deleting ||
												(!computerSampleRecording &&
													(testRecording || testSubmitting))
											}
											onClick={() => void handleToggleComputerSample()}
										>
											{computerSampleRecording ? (
												<>
													<Square
														aria-hidden="true"
														className="size-3.5 shrink-0"
													/>
													{t("ui.common.speech.speak_control.stop")}
												</>
											) : (
												<>
													<Mic
														aria-hidden="true"
														className="size-3.5 shrink-0"
													/>
													{t(
														"ui.settings.speech.voice_lock.add_computer_sample",
													)}
												</>
											)}
										</Button>
										{computerSampleRecording && (
											<Button
												type="button"
												variant="ghost"
												size="sm"
												className={WRAPPING_ACTION_BUTTON_CLASS}
												data-voice-lock-cancel-computer-sample=""
												onClick={() => cancelComputerSample()}
											>
												{t("ui.common.actions.cancel")}
											</Button>
										)}
									</>
								)}
								<Button
									type="button"
									variant="secondary"
									size="sm"
									className={WRAPPING_ACTION_BUTTON_CLASS}
									data-voice-lock-recalibrate=""
									disabled={deleting || computerSampleBusy}
									onClick={() => openModal("enroll")}
								>
									{t("ui.settings.speech.voice_lock.recalibrate")}
								</Button>
								{!confirmDelete ? (
									<Button
										ref={deleteTriggerRef}
										type="button"
										variant="ghost"
										size="sm"
										className={WRAPPING_ACTION_BUTTON_CLASS}
										data-voice-lock-delete=""
										disabled={deleting || computerSampleBusy}
										onClick={() => setConfirmDelete(true)}
									>
										<Trash2 aria-hidden="true" className="size-3.5 shrink-0" />
										{t("ui.settings.speech.voice_lock.delete_profile")}
									</Button>
								) : (
									<div
										className="flex flex-wrap items-center gap-1.5"
										onKeyDown={handleDeleteConfirmKeyDown}
									>
										<Button
											type="button"
											variant="danger"
											size="sm"
											className={WRAPPING_ACTION_BUTTON_CLASS}
											data-voice-lock-confirm-delete=""
											disabled={deleting || computerSampleBusy}
											onClick={() => void handleDeleteProfile()}
										>
											{t("ui.settings.speech.voice_lock.delete_profile")}
										</Button>
										<Button
											ref={cancelDeleteRef}
											type="button"
											variant="ghost"
											size="sm"
											className={WRAPPING_ACTION_BUTTON_CLASS}
											data-voice-lock-cancel-delete=""
											disabled={deleting}
											onClick={() => {
												restoreDeleteFocusRef.current = true;
												setConfirmDelete(false);
											}}
										>
											{t("ui.common.actions.cancel")}
										</Button>
									</div>
								)}
							</div>

							{computerSampleBusy && (
								<div
									data-voice-lock-computer-sample-status=""
									className="flex flex-col gap-1 text-meta text-ink-muted"
								>
									{computerSampleRecording ? (
										<>
											<span className="tabular-nums">
												{t("ui.settings.speech.voice_lock.modal_status", {
													status: "recording",
													seconds: formatSeconds(computerSampleElapsedMs),
												})}
											</span>
											<span>
												{t(
													"ui.settings.speech.voice_lock.computer_sample_recording_hint",
												)}
											</span>
										</>
									) : (
										<span className="flex items-center gap-1.5">
											<Spinner />
											{t("ui.settings.speech.voice_lock.modal_status", {
												status: "saving",
												seconds: formatSeconds(0),
											})}
										</span>
									)}
								</div>
							)}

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
										disabled={testSubmitting || deleting || computerSampleBusy}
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
									{testSubmitting && (
										<span className="flex items-center gap-1.5 text-meta text-ink-muted">
											<Spinner />
											{t("ui.settings.speech.voice_lock.modal_status", {
												status: "testing",
												seconds: formatSeconds(0),
											})}
										</span>
									)}
								</div>

								{testRecording && (
									<div
										data-voice-lock-mic-level-panel=""
										className="flex flex-col gap-1"
									>
										<div className="flex items-center justify-between gap-2 text-meta text-ink-muted">
											<span>
												{t("ui.settings.speech.voice_lock.mic_input_level")}
											</span>
											<span className="tabular-nums">
												{t("ui.settings.speech.voice_lock.modal_status", {
													status: "recording",
													seconds: formatSeconds(testElapsedMs),
												})}
											</span>
										</div>
										<div
											role="meter"
											aria-label={t(
												"ui.settings.speech.voice_lock.mic_input_level",
											)}
											aria-valuemin={0}
											aria-valuemax={100}
											aria-valuenow={liveLevelPct}
											data-voice-lock-mic-level-bar=""
											className="relative h-2 w-full overflow-hidden rounded-full bg-elevated"
										>
											<div
												className="h-full bg-accent transition-[width] duration-75"
												style={{ width: `${liveLevelPct}%` }}
											/>
										</div>
									</div>
								)}

								{testResult && !testRecording && (
									<div
										data-voice-lock-test-result={
											testResult.matched ? "matched" : "ignored"
										}
										className="flex flex-col gap-1.5"
									>
										<div className="relative flex h-3 items-center">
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
													data-voice-lock-match-fill=""
													className={cn(
														"h-full transition-all",
														testResult.matched ? "bg-success" : "bg-ink-dim",
													)}
													style={{ width: `${scorePct}%` }}
												/>
											</div>
											{/* Double-stroke logical-origin threshold marker: >=5.16:1 surface/success and >=8.58:1 ink/surface across all themes, RTL-aligned via insetInlineStart (D6). */}
											<div
												aria-hidden="true"
												data-voice-lock-threshold-marker=""
												className="pointer-events-none absolute inset-y-0 w-1 rounded-xs bg-surface px-px"
												style={{
													insetInlineStart: `${thresholdPct}%`,
													marginInlineStart: "-2px",
												}}
											>
												<div className="h-full w-full rounded-xs bg-ink" />
											</div>
										</div>
										<p
											className={cn(
												"text-meta tabular-nums",
												testResult.matched ? "text-success" : "text-ink-muted",
											)}
										>
											{t("ui.settings.speech.voice_lock.test_result", {
												verdict: testResult.matched ? "matched" : "ignored",
												score: formatNumber(testResult.score, {
													minimumFractionDigits: 2,
													maximumFractionDigits: 2,
												}),
												threshold: formatNumber(testResult.threshold, {
													minimumFractionDigits: 2,
													maximumFractionDigits: 2,
												}),
												snr: formatNumber(testResult.snr_db, {
													minimumFractionDigits: 1,
													maximumFractionDigits: 1,
												}),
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
								disabled={!hasRadientSession || registryDisabled}
								onClick={() => openModal("enroll")}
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
					onOpenChange={handleModalOpenChange}
					onConsentLoaded={(loaded) => {
						if (loaded.max_samples_per_profile > 0) {
							setMaxSamplesPerProfile(loaded.max_samples_per_profile);
						}
					}}
					onSuccess={(profile) => {
						void handleCalibrationSuccess(profile);
					}}
				/>
			</CardContent>
		</Card>
	);
};
