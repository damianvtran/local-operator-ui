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
	failMode: "degraded_passthrough",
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

/**
 * Normalize a persisted `stt.voice_lock.fail_mode` value.
 *
 * Omitted or blank values adopt the best-effort default (`degraded_passthrough`),
 * while any non-empty unrecognized value fails closed (`closed`) so malformed
 * config can never silently downgrade strict enforcement (S-7).
 */
export function normalizeVoiceLockFailMode(value: unknown): VoiceLockFailMode {
	if (
		value === undefined ||
		value === null ||
		(typeof value === "string" && value.trim() === "")
	) {
		return DEFAULT_VOICE_LOCK_CONFIG.failMode;
	}
	if (
		typeof value === "string" &&
		(VOICE_LOCK_FAIL_MODES as readonly string[]).includes(value)
	) {
		return value as VoiceLockFailMode;
	}
	return "closed";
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

export type VoiceLockNotice = {
	kind: "warning" | "info";
	message: string;
};

/**
 * Wait for the browser to commit and paint the current warning frame BEFORE
 * committing unfiltered degraded-passthrough text on a subsequent frame (D3).
 *
 * Waiting two animation frames guarantees at least one painted frame where the
 * persistent warning banner is visibly rendered while the draft still holds no
 * unfiltered text, regardless of when an observer's frame callback registered.
 * Returns `false` immediately if `signal` aborts before commit.
 */
export function waitForWarningPaint(signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	const useRaf =
		typeof window !== "undefined" &&
		typeof window.requestAnimationFrame === "function" &&
		typeof window.cancelAnimationFrame === "function";

	return new Promise<boolean>((resolve) => {
		let settled = false;
		let handle1: number | ReturnType<typeof setTimeout> | null = null;
		let handle2: number | ReturnType<typeof setTimeout> | null = null;

		const cleanup = () => {
			if (handle1 !== null) {
				if (useRaf) window.cancelAnimationFrame(handle1 as number);
				else clearTimeout(handle1);
				handle1 = null;
			}
			if (handle2 !== null) {
				if (useRaf) window.cancelAnimationFrame(handle2 as number);
				else clearTimeout(handle2);
				handle2 = null;
			}
			signal?.removeEventListener("abort", onAbort);
		};

		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(ok);
		};

		const onAbort = () => finish(false);
		signal?.addEventListener("abort", onAbort, { once: true });

		const schedule = (fn: () => void) =>
			useRaf ? window.requestAnimationFrame(fn) : setTimeout(fn, 0);

		handle1 = schedule(() => {
			handle1 = null;
			if (settled || signal?.aborted) {
				finish(false);
				return;
			}
			handle2 = schedule(() => {
				handle2 = null;
				finish(!signal?.aborted);
			});
		});
	});
}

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
 * Map a validated `speaker_isolation.degraded_reason` token to calm,
 * reason-specific pre-insertion warning copy.
 *
 * S-4 safety invariant: MUST ALWAYS return a non-null string for every
 * `degraded_passthrough` reason (including short clips), because callers
 * (`message-input.tsx`, `inline-edit.tsx`, `use-draft-dictation.ts`) key
 * away-delivery refusal (`failAway`), one-press auto-send cancellation
 * (`endDictatedSend`), and `waitForWarningPaint` on `degradedWarning !== null`.
 */
function degradedWarningForReason(reason: string | undefined): string {
	switch (reason) {
		case "insufficient_audio":
		case "low_confidence_short_audio":
			return t("ui.common.speech.voice_lock.degraded_warning_short_audio");
		case "profile_not_found":
		case "profile_recalibration_required":
		case "personal_auth_required":
		case "consent_required":
			return t("ui.common.speech.voice_lock.degraded_warning_profile");
		default:
			return t("ui.common.speech.voice_lock.degraded_warning");
	}
}

/**
 * Evaluate a transcription response against the Stage A Voice Lock client
 * acceptance contract (RFC §10.1 / B3).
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

	if (config.mode === "voiceprint" || config.mode === "first_speaker") {
		if (isolation === null) {
			return {
				kind: "reject",
				code: "isolation_unacknowledged",
				message: t("ui.common.speech.voice_lock.error_unacknowledged"),
			};
		}

		const expectedMatchedOutcome =
			config.mode === "voiceprint" ? "matched" : "first_speaker_kept";

		if (
			isolation.mode === config.mode &&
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
			if (isolation.outcome === expectedMatchedOutcome) {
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
			isolation.mode === config.mode &&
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
					degradedWarning: degradedWarningForReason(isolation.degraded_reason),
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

	// Mode is intentionally "off" — preserve normal pass-through when the server
	// did not isolate, while still honouring explicit valid server-reported
	// speaker_isolation outcomes (for example when the daemon enforced Voice Lock
	// before this window refreshed settings).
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
			if (
				config.failMode !== "degraded_passthrough" ||
				surface !== "attended_composer"
			) {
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
				degradedWarning: degradedWarningForReason(isolation.degraded_reason),
			};
		}
		if (
			hasText &&
			isolation.applied &&
			!isolation.degraded &&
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
