import { UserFacingError, desktopMedia, mediaError } from "./desktop-api";
import type {
	AgentSpeechRequest,
	CreateVoiceProfileParams,
	SpeakerIsolationMetadata,
	SpeakerIsolationOutcome,
	SpeechRequest,
	UpdateVoiceProfileParams,
	VoiceLockSensitivity,
	VoiceProfile,
	VoiceProfileConsent,
	VoiceProfileConsentDisclosure,
	VoiceProfileTestResult,
} from "./types";

const SPEAKER_ISOLATION_MODES = [
	"none",
	"first_speaker",
	"voiceprint",
] as const;

const SPEAKER_ISOLATION_OUTCOMES: readonly SpeakerIsolationOutcome[] = [
	"matched",
	"no_target_speech",
	"insufficient_audio",
	"degraded_passthrough",
	"none",
	"first_speaker_kept",
];

const FILTERED_ISOLATION_OUTCOMES: ReadonlySet<SpeakerIsolationOutcome> =
	new Set([
		"matched",
		"first_speaker_kept",
		"no_target_speech",
		"insufficient_audio",
	]);

const VOICE_PROFILE_SINGLE_MAX_BYTES = 10 * 1024 * 1024;
const DEGRADED_REASON_RE = /^[a-z0-9_]{1,64}$/;

function parseOptionalStringField(
	record: Record<string, unknown>,
	key: string,
): { ok: true; value?: string } | { ok: false } {
	const raw = record[key];
	if (raw === undefined || raw === null) return { ok: true };
	if (typeof raw !== "string") return { ok: false };
	return { ok: true, value: raw };
}

const VOICE_LOCK_SENSITIVITIES: readonly VoiceLockSensitivity[] = [
	"relaxed",
	"standard",
	"strict",
];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isVoiceLockSensitivity(value: unknown): value is VoiceLockSensitivity {
	return (
		typeof value === "string" &&
		(VOICE_LOCK_SENSITIVITIES as readonly string[]).includes(value)
	);
}

function isSpeakerIsolationMode(
	value: unknown,
): value is SpeakerIsolationMetadata["mode"] {
	return (
		typeof value === "string" &&
		(SPEAKER_ISOLATION_MODES as readonly string[]).includes(value)
	);
}

function isSpeakerIsolationOutcome(
	value: unknown,
): value is SpeakerIsolationOutcome {
	return (
		typeof value === "string" &&
		(SPEAKER_ISOLATION_OUTCOMES as readonly string[]).includes(value)
	);
}

function isNonNegativeInt(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		Number.isFinite(value) &&
		value >= 0
	);
}

function parseStringArray(value: unknown): string[] | null {
	if (!Array.isArray(value)) return null;
	const items: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") return null;
		items.push(entry);
	}
	return items;
}

/**
 * Strictly validate a `speaker_isolation` payload from a transcription response,
 * returning `null` whenever the payload is missing, malformed, or internally
 * contradictory (matching `parseVoicePathResolution`'s defensive pattern).
 *
 * `null` is the fail-closed answer: when Voice Lock is enabled, the dictation
 * path treats an unparseable or missing acknowledgement as
 * `isolation_unacknowledged` and never inserts unverified text.
 */
export function parseSpeakerIsolation(
	value: unknown,
): SpeakerIsolationMetadata | null {
	if (!isPlainRecord(value)) return null;
	if (typeof value.applied !== "boolean") return null;
	if (!isSpeakerIsolationMode(value.mode)) return null;
	if (!isSpeakerIsolationOutcome(value.outcome)) return null;
	if (typeof value.degraded !== "boolean") return null;

	// Contradictory flags cannot be trusted for a fail-closed biometric gate.
	if (value.applied && value.degraded) return null;
	if (value.mode === "none" && value.applied) return null;
	if (
		value.outcome === "degraded_passthrough" &&
		(value.applied || !value.degraded)
	) {
		return null;
	}
	if (
		value.degraded &&
		(value.outcome !== "degraded_passthrough" || value.applied)
	) {
		return null;
	}
	if (
		value.applied &&
		(value.outcome === "none" || value.outcome === "degraded_passthrough")
	) {
		return null;
	}
	if (
		FILTERED_ISOLATION_OUTCOMES.has(value.outcome) &&
		(!value.applied || value.degraded || value.mode === "none")
	) {
		return null;
	}

	let profileId: string | undefined;
	if (value.profile_id !== undefined && value.profile_id !== null) {
		if (typeof value.profile_id !== "string") return null;
		if (value.profile_id.length > 0) profileId = value.profile_id;
	}

	let modelId: string | undefined;
	if (value.model_id !== undefined && value.model_id !== null) {
		if (typeof value.model_id !== "string") return null;
		if (value.model_id.length > 0) modelId = value.model_id;
	}

	let sensitivity: VoiceLockSensitivity | undefined;
	if (value.sensitivity !== undefined && value.sensitivity !== null) {
		if (typeof value.sensitivity !== "string") return null;
		if (value.sensitivity.length > 0) {
			if (!isVoiceLockSensitivity(value.sensitivity)) return null;
			sensitivity = value.sensitivity;
		}
	}

	let speakersDetected = 0;
	if (value.speakers_detected !== undefined) {
		if (!isNonNegativeInt(value.speakers_detected)) return null;
		speakersDetected = value.speakers_detected;
	}

	let targetSpeakersKept: string[] = [];
	const rawKept =
		value.target_speakers_kept !== undefined
			? value.target_speakers_kept
			: value.matched_speakers;
	if (rawKept !== undefined && rawKept !== null) {
		const parsed = parseStringArray(rawKept);
		if (parsed === null) return null;
		targetSpeakersKept = parsed;
	}

	let targetConfidence: number | null = null;
	const rawConfidence =
		value.target_confidence !== undefined
			? value.target_confidence
			: value.top_match_confidence;
	if (rawConfidence !== undefined && rawConfidence !== null) {
		if (
			typeof rawConfidence !== "number" ||
			!Number.isFinite(rawConfidence) ||
			rawConfidence < -1 ||
			rawConfidence > 1
		) {
			return null;
		}
		targetConfidence = rawConfidence;
	}

	let backgroundWordsFiltered = 0;
	if (value.background_words_filtered !== undefined) {
		if (!isNonNegativeInt(value.background_words_filtered)) return null;
		backgroundWordsFiltered = value.background_words_filtered;
	}

	let filterLatencyMs: number | undefined;
	if (
		value.filter_latency_ms !== undefined &&
		value.filter_latency_ms !== null
	) {
		if (
			typeof value.filter_latency_ms !== "number" ||
			!Number.isFinite(value.filter_latency_ms) ||
			value.filter_latency_ms < 0
		) {
			return null;
		}
		filterLatencyMs = value.filter_latency_ms;
	}

	// S-5: degraded_reason is an advisory machine token only valid on degraded
	// payloads. Strictly match bounded snake_case and silently omit anything
	// else so malformed or non-degraded payloads never leak untrusted strings.
	const degradedReason =
		value.degraded === true &&
		typeof value.degraded_reason === "string" &&
		DEGRADED_REASON_RE.test(value.degraded_reason)
			? value.degraded_reason
			: undefined;

	return {
		applied: value.applied,
		mode: value.mode,
		...(profileId !== undefined ? { profile_id: profileId } : {}),
		...(modelId !== undefined ? { model_id: modelId } : {}),
		...(sensitivity !== undefined ? { sensitivity } : {}),
		outcome: value.outcome,
		degraded: value.degraded,
		...(degradedReason !== undefined
			? { degraded_reason: degradedReason }
			: {}),
		speakers_detected: speakersDetected,
		target_speakers_kept: targetSpeakersKept,
		target_confidence: targetConfidence,
		background_words_filtered: backgroundWordsFiltered,
		...(filterLatencyMs !== undefined
			? { filter_latency_ms: filterLatencyMs }
			: {}),
	};
}

/** Validate a metadata-only voice profile object returned by `/v1/stt/voice-profiles`. */
export function parseVoiceProfile(value: unknown): VoiceProfile | null {
	if (!isPlainRecord(value)) return null;
	if (typeof value.id !== "string" || value.id.length === 0) return null;
	if (typeof value.label !== "string" || value.label.length === 0) return null;
	if (!isVoiceLockSensitivity(value.sensitivity)) return null;
	if (typeof value.is_default !== "boolean") return null;
	if (typeof value.model_id !== "string") return null;
	if (!isNonNegativeInt(value.vector_dim)) return null;
	if (!isNonNegativeInt(value.vector_count)) return null;
	if (typeof value.consent_version !== "string") return null;
	if (typeof value.created_at !== "string") return null;
	if (typeof value.updated_at !== "string") return null;

	const consentAcceptedAt = parseOptionalStringField(
		value,
		"consent_accepted_at",
	);
	if (!consentAcceptedAt.ok) return null;
	const lastUsedAt = parseOptionalStringField(value, "last_used_at");
	if (!lastUsedAt.ok) return null;
	const expiresAt = parseOptionalStringField(value, "expires_at");
	if (!expiresAt.ok) return null;

	return {
		id: value.id,
		label: value.label,
		sensitivity: value.sensitivity,
		is_default: value.is_default,
		model_id: value.model_id,
		vector_dim: value.vector_dim,
		vector_count: value.vector_count,
		consent_version: value.consent_version,
		...(consentAcceptedAt.value !== undefined
			? { consent_accepted_at: consentAcceptedAt.value }
			: {}),
		created_at: value.created_at,
		updated_at: value.updated_at,
		...(lastUsedAt.value !== undefined
			? { last_used_at: lastUsedAt.value }
			: {}),
		...(expiresAt.value !== undefined ? { expires_at: expiresAt.value } : {}),
	};
}

/** Validate a `GET /v1/stt/voice-profiles` list payload. */
export function parseVoiceProfileList(value: unknown): VoiceProfile[] | null {
	const raw = isPlainRecord(value) ? value.profiles : value;
	if (!Array.isArray(raw)) return null;
	const profiles: VoiceProfile[] = [];
	for (const entry of raw) {
		const profile = parseVoiceProfile(entry);
		if (profile === null) return null;
		profiles.push(profile);
	}
	return profiles;
}

/** Validate a `GET /v1/stt/voice-profiles/consent` disclosure payload. */
export function parseVoiceProfileConsent(
	value: unknown,
): VoiceProfileConsent | null {
	if (!isPlainRecord(value)) return null;
	if (
		typeof value.consent_version !== "string" ||
		value.consent_version.trim().length === 0
	) {
		return null;
	}
	if (typeof value.zero_retention_mode !== "boolean") return null;
	if (!isNonNegativeInt(value.inactivity_expiry_months)) return null;
	if (!isNonNegativeInt(value.max_profiles)) return null;
	if (!isNonNegativeInt(value.max_samples_per_profile)) return null;
	if (!isPlainRecord(value.disclosure)) return null;
	const d = value.disclosure;
	if (
		typeof d.summary !== "string" ||
		typeof d.enrollment_processing !== "string" ||
		typeof d.storage_and_encryption !== "string" ||
		typeof d.retention_and_erasure !== "string" ||
		typeof d.batch_scratch_handling !== "string" ||
		typeof d.transcription_vendor_terms !== "string"
	) {
		return null;
	}
	const disclosure: VoiceProfileConsentDisclosure = {
		summary: d.summary,
		enrollment_processing: d.enrollment_processing,
		storage_and_encryption: d.storage_and_encryption,
		retention_and_erasure: d.retention_and_erasure,
		batch_scratch_handling: d.batch_scratch_handling,
		transcription_vendor_terms: d.transcription_vendor_terms,
	};
	return {
		consent_version: value.consent_version,
		zero_retention_mode: value.zero_retention_mode,
		inactivity_expiry_months: value.inactivity_expiry_months,
		max_profiles: value.max_profiles,
		max_samples_per_profile: value.max_samples_per_profile,
		disclosure,
	};
}

/** Validate a `POST /v1/stt/voice-profiles/:id/test` dry-run score payload. */
export function parseVoiceProfileTestResult(
	value: unknown,
): VoiceProfileTestResult | null {
	if (!isPlainRecord(value)) return null;
	if (typeof value.profile_id !== "string" || value.profile_id.length === 0) {
		return null;
	}
	if (!isVoiceLockSensitivity(value.sensitivity)) return null;
	if (
		typeof value.score !== "number" ||
		!Number.isFinite(value.score) ||
		value.score < -1 ||
		value.score > 1
	) {
		return null;
	}
	if (
		typeof value.threshold !== "number" ||
		!Number.isFinite(value.threshold) ||
		value.threshold < -1 ||
		value.threshold > 1
	) {
		return null;
	}
	let effectiveThreshold: number | undefined;
	if (
		value.effective_threshold !== undefined &&
		value.effective_threshold !== null
	) {
		if (
			typeof value.effective_threshold !== "number" ||
			!Number.isFinite(value.effective_threshold) ||
			value.effective_threshold < -1 ||
			value.effective_threshold > 1
		) {
			return null;
		}
		effectiveThreshold = value.effective_threshold;
	}
	if (typeof value.matched !== "boolean") return null;
	if (typeof value.snr_db !== "number" || !Number.isFinite(value.snr_db)) {
		return null;
	}
	if (
		typeof value.voiced_secs !== "number" ||
		!Number.isFinite(value.voiced_secs) ||
		value.voiced_secs < 0
	) {
		return null;
	}
	if (
		typeof value.duration_secs !== "number" ||
		!Number.isFinite(value.duration_secs) ||
		value.duration_secs < 0
	) {
		return null;
	}
	const presetMatches: Record<string, boolean> = {};
	if (value.preset_matches !== undefined && value.preset_matches !== null) {
		if (!isPlainRecord(value.preset_matches)) return null;
		for (const [key, entry] of Object.entries(value.preset_matches)) {
			if (typeof entry !== "boolean") return null;
			presetMatches[key] = entry;
		}
	}
	const modelId = parseOptionalStringField(value, "model_id");
	if (!modelId.ok) return null;
	return {
		profile_id: value.profile_id,
		...(modelId.value !== undefined ? { model_id: modelId.value } : {}),
		sensitivity: value.sensitivity,
		score: value.score,
		threshold: value.threshold,
		...(effectiveThreshold !== undefined
			? { effective_threshold: effectiveThreshold }
			: {}),
		matched: value.matched,
		preset_matches: presetMatches,
		snr_db: value.snr_db,
		voiced_secs: value.voiced_secs,
		duration_secs: value.duration_secs,
	};
}

/** Structured error thrown by Voice Lock profile proxy calls. */
export class VoiceProfileRequestError extends Error {
	readonly status: number;
	readonly code?: string;
	readonly refusalCode?: string;
	/** Zero-based index of the rejected enrollment clip when reported by the server (`refusal.params.sample_index`). */
	readonly sampleIndex?: number;

	constructor(
		status: number,
		detail: string,
		code?: string,
		refusalCode?: string,
		sampleIndex?: number,
	) {
		super(detail);
		this.name = "VoiceProfileRequestError";
		this.status = status;
		this.code = code;
		this.refusalCode = refusalCode;
		this.sampleIndex = sampleIndex;
	}
}

function unwrapVoiceEnvelope(body: unknown): unknown {
	if (isPlainRecord(body) && "result" in body) {
		return body.result;
	}
	return body;
}

function throwVoiceProfileMediaError(
	result: Awaited<ReturnType<typeof desktopMedia>>,
): never {
	const failure = mediaError(result);
	const refusalCode =
		result.kind === "error" ? result.refusal?.code : undefined;
	const rawSampleIndex =
		result.kind === "error" ? result.refusal?.params?.sample_index : undefined;
	const sampleIndex =
		typeof rawSampleIndex === "number" &&
		Number.isInteger(rawSampleIndex) &&
		rawSampleIndex >= 0
			? rawSampleIndex
			: undefined;
	throw new VoiceProfileRequestError(
		result.status,
		failure.message,
		failure instanceof UserFacingError ? failure.code : undefined,
		refusalCode,
		sampleIndex,
	);
}

/**
 * Speech synthesis and Voice Lock profile operations through the authenticated
 * desktop media relay. The managed backend requires the desktop bearer on these
 * routes, which only main (or the dev server proxy) can attach; the `baseUrl`
 * parameter on legacy TTS methods is kept for signature compatibility with
 * existing callers.
 */
export const SpeechApi = {
	create: async (_baseUrl: string, request: SpeechRequest): Promise<Blob> => {
		const result = await desktopMedia(
			{ op: "speech.create", request: request as Record<string, unknown> },
			null,
		);
		if (result.kind !== "bytes") throw mediaError(result);
		return new Blob([result.data as BlobPart], { type: result.mimeType });
	},

	createForAgent: async (
		_baseUrl: string,
		agentId: string,
		request: AgentSpeechRequest,
	): Promise<Blob> => {
		const result = await desktopMedia(
			{
				op: "speech.agent",
				agentId,
				request: request as Record<string, unknown>,
			},
			null,
		);
		if (result.kind !== "bytes") throw mediaError(result);
		return new Blob([result.data as BlobPart], { type: result.mimeType });
	},
};

/**
 * Radient Voice Lock Stage A profile management client calling the daemon proxy
 * routes (`/v1/stt/voice-profiles*`) through the authenticated desktop media relay.
 */
export const VoiceProfileApi = {
	/** Fetch authoritative server-issued consent version & disclosures (`GET /v1/stt/voice-profiles/consent`). */
	getVoiceProfileConsent: async (): Promise<VoiceProfileConsent> => {
		const result = await desktopMedia({ op: "voice_profile.consent" }, null);
		if (result.kind !== "json") throwVoiceProfileMediaError(result);
		const parsed = parseVoiceProfileConsent(unwrapVoiceEnvelope(result.body));
		if (parsed === null) {
			throw new VoiceProfileRequestError(
				502,
				"Voice Lock consent payload could not be validated.",
				undefined,
				"invalid_voice_profile_payload",
			);
		}
		return parsed;
	},

	/** List the signed-in account's enrolled voice profiles (`GET /v1/stt/voice-profiles`). */
	listVoiceProfiles: async (): Promise<VoiceProfile[]> => {
		const result = await desktopMedia({ op: "voice_profile.list" }, null);
		if (result.kind !== "json") throwVoiceProfileMediaError(result);
		const parsed = parseVoiceProfileList(unwrapVoiceEnvelope(result.body));
		if (parsed === null) {
			throw new VoiceProfileRequestError(
				502,
				"Voice Lock profile list payload could not be validated.",
				undefined,
				"invalid_voice_profile_payload",
			);
		}
		return parsed;
	},

	/** Enroll a new voice profile from 1–2 audio clips (`POST /v1/stt/voice-profiles`). */
	createVoiceProfile: async (
		params: CreateVoiceProfileParams,
	): Promise<VoiceProfile> => {
		if (params.files.length === 0 || params.files.length > 2) {
			throw new VoiceProfileRequestError(
				400,
				"Between 1 and 2 audio clips are required.",
				undefined,
				"enrollment_audio_invalid",
			);
		}
		const buffers: Uint8Array[] = [];
		const parts: Array<{
			fileName: string;
			mimeType: string;
			byteLength: number;
		}> = [];
		let totalBytes = 0;
		for (let i = 0; i < params.files.length; i += 1) {
			const file = params.files[i];
			const bytes = new Uint8Array(await file.arrayBuffer());
			if (bytes.byteLength === 0) {
				throw new VoiceProfileRequestError(
					400,
					"Recorded audio clip is empty.",
					undefined,
					"enrollment_audio_invalid",
				);
			}
			if (bytes.byteLength > VOICE_PROFILE_SINGLE_MAX_BYTES) {
				throw new VoiceProfileRequestError(
					413,
					"Recorded audio clip exceeds the 10 MiB upload limit.",
					undefined,
					"payload_too_large",
				);
			}
			buffers.push(bytes);
			totalBytes += bytes.byteLength;
			parts.push({
				fileName: file.name || `sample-${i + 1}.webm`,
				mimeType: file.type || "audio/webm",
				byteLength: bytes.byteLength,
			});
		}
		const packed = new Uint8Array(totalBytes);
		let offset = 0;
		for (const buf of buffers) {
			packed.set(buf, offset);
			offset += buf.byteLength;
		}
		const result = await desktopMedia(
			{
				op: "voice_profile.create",
				parts,
				consentAccepted: params.consent_accepted,
				consentVersion: params.consent_version,
				...(params.label !== undefined ? { label: params.label } : {}),
				...(params.sensitivity !== undefined
					? { sensitivity: params.sensitivity }
					: {}),
				...(params.is_default !== undefined
					? { isDefault: params.is_default }
					: {}),
			},
			packed,
		);
		if (result.kind !== "json") throwVoiceProfileMediaError(result);
		const parsed = parseVoiceProfile(unwrapVoiceEnvelope(result.body));
		if (parsed === null) {
			throw new VoiceProfileRequestError(
				502,
				"Enrolled voice profile payload could not be validated.",
				undefined,
				"invalid_voice_profile_payload",
			);
		}
		return parsed;
	},

	/** Update label, sensitivity, or default flag (`PATCH /v1/stt/voice-profiles/:id`). */
	updateVoiceProfile: async (
		profileId: string,
		fields: UpdateVoiceProfileParams,
	): Promise<VoiceProfile> => {
		const result = await desktopMedia(
			{ op: "voice_profile.update", profileId, fields },
			null,
		);
		if (result.kind !== "json") throwVoiceProfileMediaError(result);
		const parsed = parseVoiceProfile(unwrapVoiceEnvelope(result.body));
		if (parsed === null) {
			throw new VoiceProfileRequestError(
				502,
				"Updated voice profile payload could not be validated.",
				undefined,
				"invalid_voice_profile_payload",
			);
		}
		return parsed;
	},

	/** Hard-delete an owned voice profile and encrypted vectors (`DELETE /v1/stt/voice-profiles/:id`). */
	deleteVoiceProfile: async (profileId: string): Promise<void> => {
		const result = await desktopMedia(
			{ op: "voice_profile.delete", profileId },
			null,
		);
		if (result.kind !== "json") throwVoiceProfileMediaError(result);
	},

	/** Append a calibration mic sample (`POST /v1/stt/voice-profiles/:id/samples`). */
	addVoiceProfileSample: async (
		profileId: string,
		file: File,
	): Promise<VoiceProfile> => {
		const bytes = new Uint8Array(await file.arrayBuffer());
		if (bytes.byteLength === 0) {
			throw new VoiceProfileRequestError(
				400,
				"Recorded audio clip is empty.",
				undefined,
				"enrollment_audio_invalid",
			);
		}
		if (bytes.byteLength > VOICE_PROFILE_SINGLE_MAX_BYTES) {
			throw new VoiceProfileRequestError(
				413,
				"Recorded audio clip exceeds the 10 MiB upload limit.",
				undefined,
				"payload_too_large",
			);
		}
		const result = await desktopMedia(
			{
				op: "voice_profile.add_sample",
				profileId,
				fileName: file.name || "sample.webm",
				mimeType: file.type || "audio/webm",
			},
			bytes,
		);
		if (result.kind !== "json") throwVoiceProfileMediaError(result);
		const parsed = parseVoiceProfile(unwrapVoiceEnvelope(result.body));
		if (parsed === null) {
			throw new VoiceProfileRequestError(
				502,
				"Voice profile payload could not be validated.",
				undefined,
				"invalid_voice_profile_payload",
			);
		}
		return parsed;
	},

	/** Run a live mic verification test (`POST /v1/stt/voice-profiles/:id/test`). */
	testVoiceProfile: async (
		profileId: string,
		file: File,
		sensitivity?: VoiceLockSensitivity,
	): Promise<VoiceProfileTestResult> => {
		const bytes = new Uint8Array(await file.arrayBuffer());
		if (bytes.byteLength === 0) {
			throw new VoiceProfileRequestError(
				400,
				"Recorded audio clip is empty.",
				undefined,
				"enrollment_audio_invalid",
			);
		}
		if (bytes.byteLength > VOICE_PROFILE_SINGLE_MAX_BYTES) {
			throw new VoiceProfileRequestError(
				413,
				"Recorded audio clip exceeds the 10 MiB upload limit.",
				undefined,
				"payload_too_large",
			);
		}
		const result = await desktopMedia(
			{
				op: "voice_profile.test",
				profileId,
				fileName: file.name || "test-mic.webm",
				mimeType: file.type || "audio/webm",
				...(sensitivity !== undefined ? { sensitivity } : {}),
			},
			bytes,
		);
		if (result.kind !== "json") throwVoiceProfileMediaError(result);
		const parsed = parseVoiceProfileTestResult(
			unwrapVoiceEnvelope(result.body),
		);
		if (parsed === null) {
			throw new VoiceProfileRequestError(
				502,
				"Voice profile test payload could not be validated.",
				undefined,
				"invalid_voice_profile_payload",
			);
		}
		return parsed;
	},
};
