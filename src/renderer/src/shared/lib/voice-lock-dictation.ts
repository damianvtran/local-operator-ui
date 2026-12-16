import { t } from "../../../../i18n/messages";
import type { BackendSetting } from "../api/local-operator/desktop-api";
import {
	VoiceProfileRequestError,
	parseSpeakerIsolation,
} from "../api/local-operator/speech-api";
import {
	TranscriptionRequestError,
	emptyTranscriptionMessage,
} from "../api/local-operator/transcription-failure";
import type {
	RadientTranscriptionResponseData,
	VoiceLockFailMode,
	VoiceLockMode,
	VoiceLockSensitivity,
} from "../api/local-operator/types";

/**
 * Desktop microphone constraints for dictation and Voice Lock calibration
 * (RFC §10.2). Enabling hardware/browser DSP keeps quiet off-axis utterances
 * cleanly separable from ambient room noise before upload.
 */
export const VOICE_LOCK_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
	noiseSuppression: true,
	echoCancellation: true,
	autoGainControl: true,
};

/** Daemon settings registry keys owned by the Voice Lock surface (RFC §10.2). */
export const VOICE_LOCK_SETTING_KEYS = {
	mode: "stt.voice_lock.mode",
	profileId: "stt.voice_lock.profile_id",
	sensitivity: "stt.voice_lock.sensitivity",
	failMode: "stt.voice_lock.fail_mode",
} as const;

export type VoiceLockConfig = {
	mode: VoiceLockMode;
	profileId: string;
	sensitivity: VoiceLockSensitivity;
	failMode: VoiceLockFailMode;
};

export const DEFAULT_VOICE_LOCK_CONFIG: VoiceLockConfig = {
	mode: "off",
	profileId: "default",
	sensitivity: "standard",
	failMode: "closed",
};

const VOICE_LOCK_MODES: readonly VoiceLockMode[] = [
	"off",
	"first_speaker",
	"voiceprint",
];
const VOICE_LOCK_SENSITIVITIES: readonly VoiceLockSensitivity[] = [
	"relaxed",
	"standard",
	"strict",
];
const VOICE_LOCK_FAIL_MODES: readonly VoiceLockFailMode[] = [
	"closed",
	"degraded_passthrough",
];

export function normalizeVoiceLockMode(value: unknown): VoiceLockMode {
	return typeof value === "string" &&
		(VOICE_LOCK_MODES as readonly string[]).includes(value)
		? (value as VoiceLockMode)
		: DEFAULT_VOICE_LOCK_CONFIG.mode;
}

export function normalizeVoiceLockSensitivity(
	value: unknown,
): VoiceLockSensitivity {
	return typeof value === "string" &&
		(VOICE_LOCK_SENSITIVITIES as readonly string[]).includes(value)
		? (value as VoiceLockSensitivity)
		: DEFAULT_VOICE_LOCK_CONFIG.sensitivity;
}

export function normalizeVoiceLockFailMode(value: unknown): VoiceLockFailMode {
	return typeof value === "string" &&
		(VOICE_LOCK_FAIL_MODES as readonly string[]).includes(value)
		? (value as VoiceLockFailMode)
		: DEFAULT_VOICE_LOCK_CONFIG.failMode;
}

/** Extract the live Voice Lock settings from a `/v1/settings` projection. */
export function voiceLockConfigFromSettings(
	settings: readonly BackendSetting[],
): VoiceLockConfig {
	const byKey = new Map(settings.map((row) => [row.key, row.value]));
	const rawProfileId = byKey.get(VOICE_LOCK_SETTING_KEYS.profileId);
	return {
		mode: normalizeVoiceLockMode(byKey.get(VOICE_LOCK_SETTING_KEYS.mode)),
		profileId:
			typeof rawProfileId === "string" && rawProfileId.trim().length > 0
				? rawProfileId.trim()
				: DEFAULT_VOICE_LOCK_CONFIG.profileId,
		sensitivity: normalizeVoiceLockSensitivity(
			byKey.get(VOICE_LOCK_SETTING_KEYS.sensitivity),
		),
		failMode: normalizeVoiceLockFailMode(
			byKey.get(VOICE_LOCK_SETTING_KEYS.failMode),
		),
	};
}

/** Whether the connected daemon exposes the Voice Lock settings section. */
export function hasVoiceLockRegistrySettings(
	settings: readonly BackendSetting[],
): boolean {
	return settings.some((row) => row.key === VOICE_LOCK_SETTING_KEYS.mode);
}

/**
 * The dictation surface receiving the transcript.
 *
 * `degraded_passthrough` is ONLY permitted on an attended human composer where
 * the warning banner renders before insertion — NEVER on an autonomous surface
 * (RFC §10.1 / B3).
 */
export type VoiceLockDictationSurface = "attended_composer" | "autonomous";

export type VoiceLockDictationVerdict =
	| {
			kind: "insert";
			text: string;
			/** Subtle non-blocking hint (e.g. background words filtered). */
			hint: string | null;
			/** Visible warning banner that MUST be displayed before text insertion. */
			degradedWarning: string | null;
	  }
	| {
			kind: "empty";
			/** Quiet transient info hint — never an error toast. */
			hint: string;
	  }
	| {
			kind: "reject";
			code: "isolation_unacknowledged" | "isolation_unavailable";
			/** Actionable refusal message; caller must NOT insert any text. */
			message: string;
	  };

/**
 * Evaluate a transcription response against the Stage A Voice Lock fail-closed
 * client acceptance contract (RFC §10.1 / B3).
 *
 * Kept pure so every dictation surface (`message-input.tsx`, `inline-edit.tsx`,
 * `use-draft-dictation.ts`) and every unit test exercises the exact same gate.
 */
export function evaluateTranscriptionVoiceLock(
	result: RadientTranscriptionResponseData | null | undefined,
	config: VoiceLockConfig,
	surface: VoiceLockDictationSurface = "attended_composer",
): VoiceLockDictationVerdict {
	const text = typeof result?.text === "string" ? result.text : "";
	const hasText = text.trim().length > 0;
	const isolation = parseSpeakerIsolation(result?.speaker_isolation);

	if (config.mode === "voiceprint") {
		if (isolation === null) {
			return {
				kind: "reject",
				code: "isolation_unacknowledged",
				message: t("ui.common.speech.voice_lock.error_unacknowledged"),
			};
		}

		if (
			isolation.mode === "voiceprint" &&
			isolation.applied === true &&
			isolation.degraded === false
		) {
			if (isolation.outcome === "no_target_speech") {
				return {
					kind: "empty",
					hint: t("ui.common.speech.voice_lock.no_target_speech"),
				};
			}
			if (isolation.outcome === "insufficient_audio") {
				return {
					kind: "empty",
					hint: t("ui.common.speech.voice_lock.insufficient_audio"),
				};
			}
			if (isolation.outcome === "matched") {
				if (!hasText) {
					return {
						kind: "empty",
						hint: t("ui.common.speech.voice_lock.no_target_speech"),
					};
				}
				return {
					kind: "insert",
					text,
					hint:
						isolation.background_words_filtered > 0
							? t("ui.common.speech.voice_lock.ignored_background")
							: null,
					degradedWarning: null,
				};
			}
			return {
				kind: "reject",
				code: "isolation_unacknowledged",
				message: t("ui.common.speech.voice_lock.error_unacknowledged"),
			};
		}

		if (
			isolation.mode === "voiceprint" &&
			isolation.applied === false &&
			isolation.degraded === true &&
			isolation.outcome === "degraded_passthrough"
		) {
			if (
				config.failMode === "degraded_passthrough" &&
				surface === "attended_composer"
			) {
				if (!hasText) {
					return {
						kind: "empty",
						hint: emptyTranscriptionMessage(),
					};
				}
				return {
					kind: "insert",
					text,
					hint: null,
					degradedWarning: t("ui.common.speech.voice_lock.degraded_warning"),
				};
			}
			return {
				kind: "reject",
				code: "isolation_unavailable",
				message: t("ui.common.speech.voice_lock.error_unavailable"),
			};
		}

		return {
			kind: "reject",
			code: "isolation_unacknowledged",
			message: t("ui.common.speech.voice_lock.error_unacknowledged"),
		};
	}

	// Mode is "off" or "first_speaker" — still honour explicit server-reported
	// speaker_isolation outcomes (for example when the daemon enforced Voice Lock
	// before this window refreshed settings, or under first_speaker mode).
	if (isolation !== null) {
		if (isolation.outcome === "no_target_speech") {
			return {
				kind: "empty",
				hint: t("ui.common.speech.voice_lock.no_target_speech"),
			};
		}
		if (isolation.outcome === "insufficient_audio") {
			return {
				kind: "empty",
				hint: t("ui.common.speech.voice_lock.insufficient_audio"),
			};
		}
		if (
			isolation.outcome === "degraded_passthrough" &&
			isolation.degraded &&
			!isolation.applied
		) {
			if (surface !== "attended_composer") {
				return {
					kind: "reject",
					code: "isolation_unavailable",
					message: t("ui.common.speech.voice_lock.error_unavailable"),
				};
			}
			if (!hasText) {
				return {
					kind: "empty",
					hint: emptyTranscriptionMessage(),
				};
			}
			return {
				kind: "insert",
				text,
				hint: null,
				degradedWarning: t("ui.common.speech.voice_lock.degraded_warning"),
			};
		}
		if (
			hasText &&
			(isolation.outcome === "matched" ||
				isolation.outcome === "first_speaker_kept") &&
			isolation.background_words_filtered > 0
		) {
			return {
				kind: "insert",
				text,
				hint: t("ui.common.speech.voice_lock.ignored_background"),
				degradedWarning: null,
			};
		}
	}

	if (!hasText) {
		return {
			kind: "empty",
			hint: emptyTranscriptionMessage(),
		};
	}
	return {
		kind: "insert",
		text,
		hint: null,
		degradedWarning: null,
	};
}

export type VoiceLockFailureCode =
	| "isolation_unavailable"
	| "isolation_unacknowledged"
	| "personal_auth_required"
	| "voice_profile_not_found"
	| "voice_profile_recalibration_required";

const VOICE_LOCK_FAILURE_CODE_PATTERNS: ReadonlyArray<
	readonly [VoiceLockFailureCode, RegExp]
> = [
	["isolation_unavailable", /\bisolation_unavailable\b/i],
	["isolation_unacknowledged", /\bisolation_unacknowledged\b/i],
	["personal_auth_required", /\bpersonal_auth_required\b/i],
	[
		"voice_profile_recalibration_required",
		/\bvoice_profile_recalibration_required\b/i,
	],
	["voice_profile_not_found", /\bvoice_profile_not_found\b/i],
];

const VOICE_LOCK_FAILURE_SET: ReadonlySet<string> = new Set(
	VOICE_LOCK_FAILURE_CODE_PATTERNS.map(([code]) => code),
);

/**
 * Identify a structured Voice Lock failure code from a thrown transcription or
 * voice-profile error, checking the explicit refusal code first and falling
 * back to exact token detection on the error detail when an intermediary
 * flattened the envelope.
 */
export function voiceLockFailureCode(
	error: unknown,
): VoiceLockFailureCode | null {
	if (
		(error instanceof TranscriptionRequestError ||
			error instanceof VoiceProfileRequestError) &&
		error.refusalCode &&
		VOICE_LOCK_FAILURE_SET.has(error.refusalCode)
	) {
		return error.refusalCode as VoiceLockFailureCode;
	}
	const message = error instanceof Error ? error.message : "";
	if (!message) return null;
	for (const [code, pattern] of VOICE_LOCK_FAILURE_CODE_PATTERNS) {
		if (pattern.test(message)) return code;
	}
	return null;
}

/**
 * Return the actionable user-facing sentence for a Voice Lock refusal, or
 * `null` when the error is not a Voice Lock failure.
 */
export function voiceLockFailureMessage(error: unknown): string | null {
	const code = voiceLockFailureCode(error);
	if (code === null) return null;
	switch (code) {
		case "isolation_unavailable":
			return t("ui.common.speech.voice_lock.error_unavailable");
		case "isolation_unacknowledged":
			return t("ui.common.speech.voice_lock.error_unacknowledged");
		case "personal_auth_required":
			return t("ui.common.speech.voice_lock.error_personal_auth");
		case "voice_profile_not_found":
		case "voice_profile_recalibration_required":
			return t("ui.common.speech.voice_lock.error_profile_needed");
	}
}
