import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { toast } from "sonner";

/*
 * Radient Voice Lock Stage A Desktop UI test suite (RFC §5.1–§5.4, §10.1–§10.2).
 *
 * Covers the real shipped modules end-to-end via esbuild + jsdom + loopback HTTP:
 *   1. Strict `parseSpeakerIsolation` and voice-profile parsers + #5334 attribution preservation.
 *   2. Main-process media relay (`requestDesktopMedia`) for all 7 voice-profile ops + refusal codes.
 *   3. Fail-closed dictation decision matrix (`no_target_speech`, `insufficient_audio`,
 *      `matched` + background words, quiet vs warned draft-only fallback vs fail-closed,
 *      `503 isolation_unavailable`, `isolation_unacknowledged`, `personal_auth_required`,
 *      and `VOICE_LOCK_AUDIO_CONSTRAINTS`).
 *   4. Rendered Settings -> Speech `VoiceLockCard`, server-consent-bound 2-step calibration modal,
 *      quality rejection retries, profile deletion, and Live Test Mic panel.
 *   5. Zero client-side ML weights/dependencies guard.
 */

const RE_UNAVAILABLE = /Voice Lock is temporarily unavailable/;
const RE_UNACK = /could not verify speaker filtering/;
const RE_PERSONAL_AUTH = /personal Radient sign-in/;
const RE_LOW_SNR = /background noise/;
const RE_ADD_COMPUTER_SAMPLE = /Add Computer\.app mic sample/;
const RE_GRANT_MIC_PERMISSION =
	/Grant Microphone permission to Local Operator Computer/;
const RE_BACKEND_COMPAT =
	/Desktop controls need a compatible backend connection\./g;
const RE_WHITESPACE = /\s+/;

const bootstrapDOM = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
});

for (const key of Object.getOwnPropertyNames(bootstrapDOM.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis) continue;
	try {
		globalThis[key] = bootstrapDOM.window[key];
	} catch {
		// Skip jsdom accessors that refuse bare reads.
	}
}
globalThis.window = bootstrapDOM.window;
globalThis.document = bootstrapDOM.window.document;
globalThis.Event = bootstrapDOM.window.Event;
globalThis.CustomEvent = bootstrapDOM.window.CustomEvent;
globalThis.localStorage = bootstrapDOM.window.localStorage;
globalThis.sessionStorage = bootstrapDOM.window.sessionStorage;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Radix primitives in jsdom expect ResizeObserver and scrollIntoView.
if (!globalThis.ResizeObserver) {
	globalThis.ResizeObserver = class ResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	};
}
if (!globalThis.Element.prototype.scrollIntoView) {
	globalThis.Element.prototype.scrollIntoView = () => {};
}
// Quiet jsdom's unimplemented canvas stderr spam when <VoiceLockWaveform> mounts.
if (bootstrapDOM.window.HTMLCanvasElement) {
	bootstrapDOM.window.HTMLCanvasElement.prototype.getContext = () => null;
}

const { createRoot } = await import("react-dom/client");
after(() => {
	bootstrapDOM.window.close();
	globalThis.window = undefined;
	globalThis.document = undefined;
});

globalThis.window.api = {
	backend: {
		getStatus: async () => ({ state: "attached", url: "http://127.0.0.1:9/" }),
	},
	desktop: {
		request: async () => ({ status: 200, body: { result: {} } }),
		media: async () => ({ status: 200, kind: "json", body: { result: {} } }),
	},
};

const rendererBundle = await build({
	stdin: {
		contents: `
			import { createElement } from "react";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
			export {
				SpeechApi,
				VoiceProfileApi,
				VoiceProfileRequestError,
				parseSpeakerIsolation,
				parseVoiceProfile,
				parseVoiceProfileConsent,
				parseVoiceProfileList,
				parseVoiceProfileTestResult,
			} from "./src/renderer/src/shared/api/local-operator/speech-api";
			export { TranscriptionApi } from "./src/renderer/src/shared/api/local-operator/transcription-api";
			export {
				TranscriptionRequestError,
				isTransientTranscriptionFailure,
				transcriptionFailureMessage,
			} from "./src/renderer/src/shared/api/local-operator/transcription-failure";
			export { speechFailureCopy } from "./src/renderer/src/shared/lib/speech-errors";
			export {
				VOICE_LOCK_AUDIO_CONSTRAINTS,
				VOICE_LOCK_SETTING_KEYS,
				DEFAULT_VOICE_LOCK_CONFIG,
				evaluateTranscriptionVoiceLock,
				hasVoiceLockRegistrySettings,
				normalizeVoiceLockFailMode,
				voiceLockConfigFromSettings,
				voiceLockFailureMessage,
			} from "./src/renderer/src/shared/lib/voice-lock-dictation";
			export {
				createSpeechDetector,
				encodePcm16Wav,
				evaluateLocalClipQuality,
				resampleMonoPcm,
				startGuidedVoiceCapture,
			} from "./src/renderer/src/shared/lib/voice-lock-recorder";
			export { VoiceLockCard } from "./src/renderer/src/features/settings/components/voice-lock-card";
			export {
				VoiceLockCalibrationModal,
				resolveEnrollmentErrorCode,
			} from "./src/renderer/src/features/settings/components/voice-lock-calibration-modal";
			export { useDraftDictation } from "./src/renderer/src/shared/hooks/use-draft-dictation";
			export {
				getVoiceLockConfig,
				setVoiceLockConfig,
				resetVoiceLockConfigForTest,
			} from "./src/renderer/src/shared/hooks/use-speech-to-text-manager";
			export { setLocale } from "./src/i18n";
			export { createElement };
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	define: { "import.meta.env": "{}" },
	external: [
		"react",
		"react-dom",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	packages: "external",
	loader: { ".css": "empty" },
	jsx: "automatic",
	write: false,
});

const mainBundle = await build({
	stdin: {
		contents: `
			export { requestDesktopMedia } from "./src/main/desktop-media";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	packages: "external",
	write: false,
});

const rendererBundlePath = new URL(
	"./_voice-lock-renderer.bundle.mjs",
	import.meta.url,
);
const mainBundlePath = new URL(
	"./_voice-lock-main.bundle.mjs",
	import.meta.url,
);
await writeFile(rendererBundlePath, rendererBundle.outputFiles[0].text);
await writeFile(mainBundlePath, mainBundle.outputFiles[0].text);
after(async () => {
	await Promise.all([
		unlink(rendererBundlePath).catch(() => {}),
		unlink(mainBundlePath).catch(() => {}),
	]);
});

const {
	QueryClient,
	QueryClientProvider,
	createElement,
	VoiceProfileApi,
	VoiceProfileRequestError,
	parseSpeakerIsolation,
	parseVoiceProfileConsent,
	parseVoiceProfileList,
	parseVoiceProfileTestResult,
	TranscriptionApi,
	TranscriptionRequestError,
	isTransientTranscriptionFailure,
	transcriptionFailureMessage,
	speechFailureCopy,
	VOICE_LOCK_AUDIO_CONSTRAINTS,
	VOICE_LOCK_SETTING_KEYS,
	DEFAULT_VOICE_LOCK_CONFIG,
	evaluateTranscriptionVoiceLock,
	normalizeVoiceLockFailMode,
	voiceLockConfigFromSettings,
	createSpeechDetector,
	encodePcm16Wav,
	evaluateLocalClipQuality,
	resampleMonoPcm,
	startGuidedVoiceCapture,
	VoiceLockCard,
	VoiceLockCalibrationModal,
	resolveEnrollmentErrorCode,
	useDraftDictation,
	getVoiceLockConfig,
	resetVoiceLockConfigForTest,
	setLocale,
} = await import(rendererBundlePath.href);
const { requestDesktopMedia } = await import(mainBundlePath.href);

// ---------------------------------------------------------------------------
// 1. Strict runtime parsing + #5334 attribution preservation
// ---------------------------------------------------------------------------

const FULL_CONSENT = {
	consent_version: "2026-12-15.v1",
	zero_retention_mode: false,
	inactivity_expiry_months: 12,
	max_profiles: 3,
	max_samples_per_profile: 4,
	disclosure: {
		summary: "In-cluster voiceprint enrollment for Voice Lock.",
		enrollment_processing:
			"Enrollment clips are processed strictly in memory inside the cluster.",
		storage_and_encryption: "SERVER_STORAGE_DISCLOSURE_EXACT",
		retention_and_erasure:
			"Delete your profile anytime to erase all vectors immediately.",
		batch_scratch_handling: "SERVER_SCRATCH_DISCLOSURE_EXACT",
		transcription_vendor_terms: "SERVER_VENDOR_RETENTION_EXACT",
	},
};

const makeProfile = (overrides = {}) => ({
	id: "vp_calibrated",
	label: "My Voice",
	sensitivity: "standard",
	is_default: true,
	model_id: "wespeaker-ecapa-tdnn512-lm-v1",
	vector_dim: 192,
	vector_count: 2,
	consent_version: "2026-12-15.v1",
	created_at: "2026-12-15T12:00:00Z",
	updated_at: "2026-12-15T12:00:00Z",
	...overrides,
});

const makeTestResponse = (overrides = {}) => ({
	profile_id: "vp_calibrated",
	model_id: "wespeaker-ecapa-tdnn512-lm-v1",
	sensitivity: "standard",
	score: 0.88,
	threshold: 0.65,
	matched: true,
	preset_matches: { relaxed: true, standard: true, strict: true },
	snr_db: 24.5,
	voiced_secs: 3.1,
	duration_secs: 3.6,
	...overrides,
});

test("parseSpeakerIsolation validates every field strictly and rejects malformed payloads", () => {
	const valid = parseSpeakerIsolation({
		applied: true,
		mode: "voiceprint",
		profile_id: "vp_01JXYZ",
		outcome: "matched",
		degraded: false,
		speakers_detected: 2,
		target_speakers_kept: ["speaker_0"],
		target_confidence: 0.87,
		background_words_filtered: 9,
		filter_latency_ms: 42,
	});
	assert.deepEqual(valid, {
		applied: true,
		mode: "voiceprint",
		profile_id: "vp_01JXYZ",
		outcome: "matched",
		degraded: false,
		speakers_detected: 2,
		target_speakers_kept: ["speaker_0"],
		target_confidence: 0.87,
		background_words_filtered: 9,
		filter_latency_ms: 42,
	});

	// Nullable profile_id and target_confidence are accepted cleanly.
	const firstSpeaker = parseSpeakerIsolation({
		applied: true,
		mode: "first_speaker",
		profile_id: null,
		outcome: "first_speaker_kept",
		degraded: false,
		speakers_detected: 1,
		target_speakers_kept: ["speaker_0"],
		target_confidence: null,
		background_words_filtered: 0,
		filter_latency_ms: 14,
	});
	assert.equal(firstSpeaker?.profile_id, undefined);
	assert.equal(firstSpeaker?.target_confidence, null);

	// Contradictory flags and malformed inputs fail closed (return null).
	assert.equal(parseSpeakerIsolation(null), null);
	assert.equal(parseSpeakerIsolation("matched"), null);
	assert.equal(
		parseSpeakerIsolation({ ...valid, applied: true, degraded: true }),
		null,
	);
	assert.equal(
		parseSpeakerIsolation({
			...valid,
			applied: true,
			degraded: false,
			outcome: "degraded_passthrough",
		}),
		null,
	);
	assert.equal(parseSpeakerIsolation({ ...valid, mode: "unknown_mode" }), null);
	assert.equal(
		parseSpeakerIsolation({ ...valid, outcome: "mystery_outcome" }),
		null,
	);
	assert.equal(parseSpeakerIsolation({ ...valid, applied: "true" }), null);
	assert.equal(
		parseSpeakerIsolation({ ...valid, speakers_detected: -1 }),
		null,
	);
	assert.equal(
		parseSpeakerIsolation({ ...valid, target_speakers_kept: [123] }),
		null,
	);
	assert.equal(
		parseSpeakerIsolation({ ...valid, target_confidence: Number.NaN }),
		null,
	);
	assert.equal(
		parseSpeakerIsolation({ ...valid, filter_latency_ms: -5 }),
		null,
	);
	// M3: reject contradictory mode/applied/degraded/outcome combinations.
	assert.equal(
		parseSpeakerIsolation({
			...valid,
			applied: true,
			mode: "none",
			outcome: "matched",
			degraded: false,
		}),
		null,
	);
	assert.equal(
		parseSpeakerIsolation({
			...valid,
			applied: false,
			mode: "voiceprint",
			outcome: "matched",
			degraded: true,
		}),
		null,
	);
	assert.equal(
		parseSpeakerIsolation({
			...valid,
			applied: false,
			mode: "voiceprint",
			outcome: "matched",
			degraded: false,
		}),
		null,
	);
	assert.equal(
		parseSpeakerIsolation({
			...valid,
			applied: false,
			mode: "voiceprint",
			outcome: "none",
			degraded: true,
		}),
		null,
	);
	assert.equal(
		parseSpeakerIsolation({
			...valid,
			applied: true,
			mode: "voiceprint",
			outcome: "none",
			degraded: false,
		}),
		null,
	);
	assert.equal(
		parseSpeakerIsolation({
			...valid,
			applied: false,
			mode: "first_speaker",
			outcome: "first_speaker_kept",
			degraded: false,
		}),
		null,
	);
	// m3: cosine bounds [-1, 1] and strict optional string validation.
	assert.equal(
		parseVoiceProfileTestResult(makeTestResponse({ score: 1.5 })),
		null,
	);
	assert.equal(
		parseVoiceProfileTestResult(makeTestResponse({ threshold: -1.5 })),
		null,
	);
	assert.equal(
		parseVoiceProfileTestResult(makeTestResponse({ model_id: 123 })),
		null,
	);
	assert.equal(
		parseVoiceProfileList({
			profiles: [makeProfile({ consent_accepted_at: 42 })],
		}),
		null,
	);
	assert.equal(
		parseVoiceProfileList({
			profiles: [makeProfile({ last_used_at: {} })],
		}),
		null,
	);

	// S-5: degraded_reason is preserved ONLY when degraded === true AND strictly
	// matches /^[a-z0-9_]{1,64}$/; invalid or non-degraded values are omitted.
	const degradedBase = {
		applied: false,
		mode: "voiceprint",
		profile_id: "vp_01JXYZ",
		outcome: "degraded_passthrough",
		degraded: true,
		speakers_detected: 1,
		target_speakers_kept: [],
		target_confidence: null,
		background_words_filtered: 0,
	};
	for (const validReason of [
		"insufficient_audio",
		"low_confidence_short_audio",
		"profile_not_found",
		"profile_recalibration_required",
		"personal_auth_required",
		"consent_required",
		"service_unavailable",
		"a".repeat(64),
	]) {
		const parsed = parseSpeakerIsolation({
			...degradedBase,
			degraded_reason: validReason,
		});
		assert.equal(parsed?.degraded_reason, validReason);
	}
	for (const invalidReason of [
		"",
		"INSUFFICIENT_AUDIO",
		"short-audio",
		"short audio",
		"<script>alert(1)</script>",
		"a".repeat(65),
		123,
		true,
		{},
		null,
		undefined,
	]) {
		const parsed = parseSpeakerIsolation({
			...degradedBase,
			degraded_reason: invalidReason,
		});
		assert.ok(
			parsed !== null,
			`valid degraded payload kept for ${String(invalidReason)}`,
		);
		assert.equal("degraded_reason" in parsed, false);
	}
	// Strip degraded_reason when degraded === false even if token syntax is valid.
	const nonDegradedWithReason = parseSpeakerIsolation({
		...valid,
		degraded_reason: "insufficient_audio",
	});
	assert.ok(nonDegradedWithReason !== null);
	assert.equal("degraded_reason" in nonDegradedWithReason, false);

	// VoiceProfileTestResult optional effective_threshold parsing (keeps threshold intact).
	const testWithoutEffective = parseVoiceProfileTestResult(makeTestResponse());
	assert.equal(testWithoutEffective?.threshold, 0.65);
	assert.equal("effective_threshold" in testWithoutEffective, false);
	const testWithEffective = parseVoiceProfileTestResult(
		makeTestResponse({ threshold: 0.65, effective_threshold: 0.72 }),
	);
	assert.equal(testWithEffective?.threshold, 0.65);
	assert.equal(testWithEffective?.effective_threshold, 0.72);
	const testWithNullEffective = parseVoiceProfileTestResult(
		makeTestResponse({ effective_threshold: null }),
	);
	assert.ok(testWithNullEffective !== null);
	assert.equal("effective_threshold" in testWithNullEffective, false);
	assert.equal(
		parseVoiceProfileTestResult(makeTestResponse({ effective_threshold: 1.5 })),
		null,
	);
	assert.equal(
		parseVoiceProfileTestResult(
			makeTestResponse({ effective_threshold: -1.5 }),
		),
		null,
	);
	assert.equal(
		parseVoiceProfileTestResult(
			makeTestResponse({ effective_threshold: Number.NaN }),
		),
		null,
	);
	assert.equal(
		parseVoiceProfileTestResult(
			makeTestResponse({ effective_threshold: "0.72" }),
		),
		null,
	);
});

test("TranscriptionApi.createTranscription preserves #5334 attribution (cost, provider, receipt) and parses speaker_isolation", async () => {
	const sentOps = [];
	const prevMedia = globalThis.window.api.desktop.media;
	globalThis.window.api.desktop.media = async (op) => {
		sentOps.push(op);
		return {
			status: 200,
			kind: "json",
			body: {
				status: 200,
				message: "ok",
				result: {
					text: "ship the release",
					provider: "radient",
					status: "completed",
					cost: 0.0021,
					receipt: {
						correlation_id: "corr-5334",
						billed_usd: 0.0021,
					},
					speaker_isolation: {
						applied: true,
						mode: "voiceprint",
						profile_id: "vp_primary",
						outcome: "matched",
						degraded: false,
						speakers_detected: 2,
						target_speakers_kept: ["speaker_0"],
						target_confidence: 0.89,
						background_words_filtered: 6,
						filter_latency_ms: 51,
					},
				},
			},
		};
	};
	try {
		const res = await TranscriptionApi.createTranscription(
			"http://127.0.0.1:1111",
			{
				composer: true,
				file: new File([new Uint8Array([1, 2, 3, 4])], "take.webm", {
					type: "audio/webm",
				}),
				speaker_isolation: "voiceprint",
				voice_profile_id: "vp_primary",
				isolation_sensitivity: "standard",
				isolation_fail_mode: "closed",
			},
		);
		assert.equal(res.result.text, "ship the release");
		assert.equal(res.result.provider, "radient");
		assert.equal(res.result.cost, 0.0021);
		assert.deepEqual(res.result.receipt, {
			correlation_id: "corr-5334",
			billed_usd: 0.0021,
		});
		assert.equal(res.result.speaker_isolation?.outcome, "matched");
		assert.equal(res.result.speaker_isolation?.background_words_filtered, 6);
		assert.equal(sentOps[0].op, "stt.transcribe");
		assert.equal(sentOps[0].fields.composer, "true");
		assert.equal(sentOps[0].fields.speaker_isolation, "voiceprint");
		assert.equal(sentOps[0].fields.voice_profile_id, "vp_primary");
		assert.equal(sentOps[0].fields.isolation_sensitivity, "standard");
		assert.equal(sentOps[0].fields.isolation_fail_mode, "closed");
	} finally {
		globalThis.window.api.desktop.media = prevMedia;
	}
});

test("Voice Lock refusals (503 isolation_unavailable, isolation_unacknowledged, personal_auth_required) fail closed with actionable messages", () => {
	const unavailable = new TranscriptionRequestError(
		503,
		"Voice Lock service unavailable",
		undefined,
		"isolation_unavailable",
	);
	// Never silently auto-retry or fall back to an unfiltered provider.
	assert.equal(isTransientTranscriptionFailure(unavailable), false);
	assert.match(transcriptionFailureMessage(unavailable), RE_UNAVAILABLE);
	assert.match(speechFailureCopy(unavailable), RE_UNAVAILABLE);

	const unack = new TranscriptionRequestError(
		503,
		"Upstream omitted speaker isolation receipt",
		undefined,
		"isolation_unacknowledged",
	);
	assert.equal(isTransientTranscriptionFailure(unack), false);
	assert.match(transcriptionFailureMessage(unack), RE_UNACK);

	const personalAuth = new TranscriptionRequestError(
		403,
		"Personal Radient sign-in required",
		undefined,
		"personal_auth_required",
	);
	assert.equal(isTransientTranscriptionFailure(personalAuth), false);
	assert.match(transcriptionFailureMessage(personalAuth), RE_PERSONAL_AUTH);
});

test("VoiceProfileApi calls all 7 media relay operations and validates responses", async () => {
	const previousMedia = globalThis.window.api.desktop.media;
	const opsSeen = [];
	const profileBody = makeProfile({ id: "vp_api_1", label: "Desk" });
	globalThis.window.api.desktop.media = async (op) => {
		opsSeen.push(op.op);
		switch (op.op) {
			case "voice_profile.consent":
				return { status: 200, kind: "json", body: { result: FULL_CONSENT } };
			case "voice_profile.list":
				return {
					status: 200,
					kind: "json",
					body: { result: { profiles: [profileBody] } },
				};
			case "voice_profile.create":
				return { status: 201, kind: "json", body: { result: profileBody } };
			case "voice_profile.update":
				return {
					status: 200,
					kind: "json",
					body: { result: { ...profileBody, sensitivity: "strict" } },
				};
			case "voice_profile.add_sample":
				return {
					status: 200,
					kind: "json",
					body: { result: { ...profileBody, vector_count: 3 } },
				};
			case "voice_profile.test":
				return {
					status: 200,
					kind: "json",
					body: { result: makeTestResponse({ profile_id: "vp_api_1" }) },
				};
			case "voice_profile.delete":
				return {
					status: 200,
					kind: "json",
					body: { result: { deleted: true } },
				};
			default:
				return { status: 404, kind: "error", detail: "unknown" };
		}
	};
	try {
		const clip = new File([new Uint8Array([1, 2, 3, 4])], "s.webm", {
			type: "audio/webm",
		});
		const consent = await VoiceProfileApi.getVoiceProfileConsent();
		assert.equal(consent.consent_version, "2026-12-15.v1");
		const list = await VoiceProfileApi.listVoiceProfiles();
		assert.equal(list.length, 1);
		const created = await VoiceProfileApi.createVoiceProfile({
			files: [clip],
			consent_accepted: true,
			consent_version: consent.consent_version,
			label: "Desk",
		});
		assert.equal(created.id, "vp_api_1");
		const updated = await VoiceProfileApi.updateVoiceProfile("vp_api_1", {
			sensitivity: "strict",
		});
		assert.equal(updated.sensitivity, "strict");
		const sampled = await VoiceProfileApi.addVoiceProfileSample(
			"vp_api_1",
			clip,
		);
		assert.equal(sampled.vector_count, 3);
		const tested = await VoiceProfileApi.testVoiceProfile("vp_api_1", clip);
		assert.equal(tested.matched, true);
		await VoiceProfileApi.deleteVoiceProfile("vp_api_1");
		// m5: 0-byte clip is rejected client-side before hitting desktopMedia.
		const emptyClip = new File([new Uint8Array([])], "empty.webm", {
			type: "audio/webm",
		});
		await assert.rejects(
			() =>
				VoiceProfileApi.createVoiceProfile({
					files: [emptyClip],
					consent_accepted: true,
					consent_version: consent.consent_version,
				}),
			(err) =>
				err instanceof VoiceProfileRequestError &&
				err.refusalCode === "enrollment_audio_invalid",
		);
		assert.deepEqual(opsSeen, [
			"voice_profile.consent",
			"voice_profile.list",
			"voice_profile.create",
			"voice_profile.update",
			"voice_profile.add_sample",
			"voice_profile.test",
			"voice_profile.delete",
		]);
	} finally {
		globalThis.window.api.desktop.media = previousMedia;
	}
});

// ---------------------------------------------------------------------------
// 2. Dictation UX & fail-closed decision matrix
// ---------------------------------------------------------------------------

test("evaluateTranscriptionVoiceLock keeps degraded inserts draft-only regardless of warning visibility", () => {
	const voiceprintCfg = {
		mode: "voiceprint",
		sensitivity: "standard",
		profileId: "default",
		failMode: "closed",
	};

	// no_target_speech -> clean empty, quiet hint, NEVER inserts text
	const noTarget = evaluateTranscriptionVoiceLock(
		{
			text: "stray background words",
			provider: "radient",
			status: "completed",
			speaker_isolation: {
				applied: true,
				mode: "voiceprint",
				profile_id: "vp_1",
				outcome: "no_target_speech",
				degraded: false,
				speakers_detected: 1,
				target_speakers_kept: [],
				target_confidence: 0.21,
				background_words_filtered: 4,
				filter_latency_ms: 35,
			},
		},
		voiceprintCfg,
		"attended_composer",
	);
	assert.equal(noTarget.kind, "empty");
	assert.equal(noTarget.hint, "Only background speech detected");

	// insufficient_audio -> clean empty, quiet hint
	const shortClip = evaluateTranscriptionVoiceLock(
		{
			text: "",
			provider: "radient",
			status: "completed",
			speaker_isolation: {
				applied: true,
				mode: "voiceprint",
				profile_id: "vp_1",
				outcome: "insufficient_audio",
				degraded: false,
				speakers_detected: 0,
				target_speakers_kept: [],
				target_confidence: null,
				background_words_filtered: 0,
				filter_latency_ms: 12,
			},
		},
		voiceprintCfg,
		"attended_composer",
	);
	assert.equal(shortClip.kind, "empty");
	assert.equal(shortClip.hint, "Speech too short to verify voice");

	// matched with background_words_filtered > 0 -> insert + subtle hint
	const matchedFiltered = evaluateTranscriptionVoiceLock(
		{
			text: "open pull request",
			provider: "radient",
			status: "completed",
			speaker_isolation: {
				applied: true,
				mode: "voiceprint",
				profile_id: "vp_1",
				outcome: "matched",
				degraded: false,
				speakers_detected: 2,
				target_speakers_kept: ["speaker_0"],
				target_confidence: 0.91,
				background_words_filtered: 7,
				filter_latency_ms: 48,
			},
		},
		voiceprintCfg,
		"attended_composer",
	);
	assert.equal(matchedFiltered.kind, "insert");
	assert.equal(matchedFiltered.text, "open pull request");
	assert.equal(matchedFiltered.draftOnly, false);
	assert.equal(matchedFiltered.hint, "Ignored background speech");

	// degraded_passthrough under failMode="closed" -> FAIL CLOSED (never insert)
	const degradedPayload = {
		text: "unverified dictation",
		provider: "radient",
		status: "completed",
		speaker_isolation: {
			applied: false,
			mode: "voiceprint",
			profile_id: "vp_1",
			outcome: "degraded_passthrough",
			degraded: true,
			speakers_detected: 1,
			target_speakers_kept: [],
			target_confidence: null,
			background_words_filtered: 0,
			filter_latency_ms: 0,
		},
	};
	const closedReject = evaluateTranscriptionVoiceLock(
		degradedPayload,
		voiceprintCfg,
		"attended_composer",
	);
	assert.equal(closedReject.kind, "reject");
	assert.equal(closedReject.code, "isolation_unavailable");

	// degraded_passthrough under failMode="degraded_passthrough" on autonomous path -> STILL FAIL CLOSED
	const unattendedReject = evaluateTranscriptionVoiceLock(
		degradedPayload,
		{ ...voiceprintCfg, failMode: "degraded_passthrough" },
		"autonomous",
	);
	assert.equal(unattendedReject.kind, "reject");
	assert.equal(unattendedReject.code, "isolation_unavailable");

	// No reason reported: best effort still warns before insertion.
	const attendedWarn = evaluateTranscriptionVoiceLock(
		degradedPayload,
		{ ...voiceprintCfg, failMode: "degraded_passthrough" },
		"attended_composer",
	);
	assert.equal(attendedWarn.kind, "insert");
	assert.equal(attendedWarn.text, "unverified dictation");
	assert.equal(
		attendedWarn.degradedWarning,
		"Voice Lock couldn't verify — inserted without filtering",
	);

	// Short clips skip the warning, not the attended-only delivery restriction.
	// The daemon can enforce Voice Lock before this window refreshes its settings.
	assert.equal(DEFAULT_VOICE_LOCK_CONFIG.failMode, "degraded_passthrough");
	const defaultVoiceprintCfg = {
		...DEFAULT_VOICE_LOCK_CONFIG,
		mode: "voiceprint",
	};
	const degradedReasonCases = [
		["insufficient_audio", null],
		["low_confidence_short_audio", null],
		[
			"profile_not_found",
			"Voice Lock isn't ready — inserted without filtering",
		],
		[
			"profile_recalibration_required",
			"Voice Lock isn't ready — inserted without filtering",
		],
		[
			"personal_auth_required",
			"Voice Lock isn't ready — inserted without filtering",
		],
		["consent_required", "Voice Lock isn't ready — inserted without filtering"],
		[
			"service_unavailable",
			"Voice Lock couldn't verify — inserted without filtering",
		],
		[
			"future_unknown_reason",
			"Voice Lock couldn't verify — inserted without filtering",
		],
		[
			"<script>malformed</script>",
			"Voice Lock couldn't verify — inserted without filtering",
		],
		[undefined, "Voice Lock couldn't verify — inserted without filtering"],
	];
	for (const [reason, expectedWarning] of degradedReasonCases) {
		const payload = {
			...degradedPayload,
			speaker_isolation: {
				...degradedPayload.speaker_isolation,
				...(reason !== undefined ? { degraded_reason: reason } : {}),
			},
		};
		const attended = evaluateTranscriptionVoiceLock(
			payload,
			defaultVoiceprintCfg,
			"attended_composer",
		);
		assert.equal(
			attended.kind,
			"insert",
			`attended insert for ${String(reason)}`,
		);
		assert.equal(attended.text, "unverified dictation");
		assert.equal(attended.degradedWarning, expectedWarning, String(reason));
		assert.equal(attended.hint, null);
		assert.equal(attended.draftOnly, true, `draft only: ${String(reason)}`);
		assert.deepEqual(
			evaluateTranscriptionVoiceLock(payload, DEFAULT_VOICE_LOCK_CONFIG),
			attended,
			`stale off config: ${String(reason)}`,
		);
		assert.equal(
			evaluateTranscriptionVoiceLock(
				{ ...payload, text: " " },
				defaultVoiceprintCfg,
			).kind,
			"empty",
		);

		const autonomous = evaluateTranscriptionVoiceLock(
			payload,
			defaultVoiceprintCfg,
			"autonomous",
		);
		assert.equal(
			autonomous.kind,
			"reject",
			`autonomous reject for ${String(reason)}`,
		);
		assert.equal(autonomous.code, "isolation_unavailable");

		const mismatch = evaluateTranscriptionVoiceLock(payload, {
			...defaultVoiceprintCfg,
			mode: "first_speaker",
		});
		assert.equal(mismatch.code, "isolation_unacknowledged", String(reason));

		const strict = evaluateTranscriptionVoiceLock(
			payload,
			voiceprintCfg,
			"attended_composer",
		);
		assert.equal(strict.kind, "reject", `strict reject for ${String(reason)}`);
		assert.equal(strict.code, "isolation_unavailable");
	}

	// Mode "off" still respects failMode and surface.
	const offDegradedAutonomous = evaluateTranscriptionVoiceLock(
		degradedPayload,
		{ ...DEFAULT_VOICE_LOCK_CONFIG, mode: "off" },
		"autonomous",
	);
	assert.equal(offDegradedAutonomous.kind, "reject");
	assert.equal(offDegradedAutonomous.code, "isolation_unavailable");
	const offDegradedClosed = evaluateTranscriptionVoiceLock(
		degradedPayload,
		{ ...DEFAULT_VOICE_LOCK_CONFIG, mode: "off", failMode: "closed" },
		"attended_composer",
	);
	assert.equal(offDegradedClosed.kind, "reject");
	assert.equal(offDegradedClosed.code, "isolation_unavailable");

	// Missing speaker_isolation receipt when Voice Lock is active -> FAIL CLOSED
	const unacknowledged = evaluateTranscriptionVoiceLock(
		{
			text: "silent bypass attempt",
			provider: "radient",
			status: "completed",
		},
		voiceprintCfg,
		"attended_composer",
	);
	assert.equal(unacknowledged.kind, "reject");
	assert.equal(unacknowledged.code, "isolation_unacknowledged");

	// D2 + M3: first_speaker with failMode="closed" MUST fail closed on malformed {} and degraded_passthrough.
	const firstSpeakerClosed = {
		mode: "first_speaker",
		sensitivity: "standard",
		profileId: "default",
		failMode: "closed",
	};
	const firstSpeakerMalformed = evaluateTranscriptionVoiceLock(
		{
			text: "test transcript",
			provider: "radient",
			status: "completed",
			speaker_isolation: {},
		},
		firstSpeakerClosed,
		"attended_composer",
	);
	assert.equal(firstSpeakerMalformed.kind, "reject");
	assert.equal(firstSpeakerMalformed.code, "isolation_unacknowledged");

	const firstSpeakerDegradedClosed = evaluateTranscriptionVoiceLock(
		{
			text: "test transcript",
			provider: "radient",
			status: "completed",
			speaker_isolation: {
				applied: false,
				mode: "first_speaker",
				outcome: "degraded_passthrough",
				degraded: true,
				speakers_detected: 1,
				target_speakers_kept: [],
				target_confidence: null,
				background_words_filtered: 0,
			},
		},
		firstSpeakerClosed,
		"attended_composer",
	);
	assert.equal(firstSpeakerDegradedClosed.kind, "reject");
	assert.equal(firstSpeakerDegradedClosed.code, "isolation_unavailable");

	const firstSpeakerValid = evaluateTranscriptionVoiceLock(
		{
			text: "kept first speaker",
			provider: "radient",
			status: "completed",
			speaker_isolation: {
				applied: true,
				mode: "first_speaker",
				outcome: "first_speaker_kept",
				degraded: false,
				speakers_detected: 2,
				target_speakers_kept: ["speaker_0"],
				target_confidence: null,
				background_words_filtered: 3,
			},
		},
		firstSpeakerClosed,
		"attended_composer",
	);
	assert.equal(firstSpeakerValid.kind, "insert");
	assert.equal(firstSpeakerValid.text, "kept first speaker");
	assert.equal(firstSpeakerValid.hint, "Ignored background speech");

	// Mode "off" preserves pass-through when server sends no speaker_isolation.
	const offPass = evaluateTranscriptionVoiceLock(
		{ text: "plain dictation", provider: "radient", status: "completed" },
		{
			mode: "off",
			sensitivity: "standard",
			profileId: "default",
			failMode: "closed",
		},
		"attended_composer",
	);
	assert.equal(offPass.kind, "insert");
	assert.equal(offPass.text, "plain dictation");
	assert.equal(offPass.degradedWarning, null);
	assert.equal(offPass.draftOnly, false);

	// RFC §10.2 desktop mic capture constraints
	assert.deepEqual(VOICE_LOCK_AUDIO_CONSTRAINTS, {
		echoCancellation: true,
		noiseSuppression: true,
		autoGainControl: true,
	});
});

test("normalizeVoiceLockFailMode defaults omitted/blank to degraded_passthrough and fails closed on malformed values (S-7)", () => {
	assert.equal(normalizeVoiceLockFailMode(undefined), "degraded_passthrough");
	assert.equal(normalizeVoiceLockFailMode(null), "degraded_passthrough");
	assert.equal(normalizeVoiceLockFailMode(""), "degraded_passthrough");
	assert.equal(normalizeVoiceLockFailMode("   "), "degraded_passthrough");
	assert.equal(
		normalizeVoiceLockFailMode("degraded_passthrough"),
		"degraded_passthrough",
	);
	assert.equal(normalizeVoiceLockFailMode("closed"), "closed");

	for (const malformed of [
		"open",
		"allow_all",
		"CLOSED",
		" degraded_passthrough ",
		123,
		true,
		false,
		{},
		[],
	]) {
		assert.equal(
			normalizeVoiceLockFailMode(malformed),
			"closed",
			`malformed failMode ${JSON.stringify(malformed)} must fail closed`,
		);
	}

	assert.deepEqual(voiceLockConfigFromSettings([]), {
		mode: "off",
		sensitivity: "standard",
		profileId: "default",
		failMode: "degraded_passthrough",
	});
	assert.equal(
		voiceLockConfigFromSettings([
			{ key: VOICE_LOCK_SETTING_KEYS.failMode, value: "" },
		]).failMode,
		"degraded_passthrough",
	);
	assert.equal(
		voiceLockConfigFromSettings([
			{ key: VOICE_LOCK_SETTING_KEYS.failMode, value: "closed" },
		]).failMode,
		"closed",
	);
	assert.equal(
		voiceLockConfigFromSettings([
			{ key: VOICE_LOCK_SETTING_KEYS.failMode, value: "open" },
		]).failMode,
		"closed",
	);
});

// ---------------------------------------------------------------------------
// 3. Main-process media relay (`requestDesktopMedia`) against loopback daemon
// ---------------------------------------------------------------------------

test("requestDesktopMedia routes all Voice Lock proxy ops and forwards structured refusal codes", async (t) => {
	const received = [];
	const server = http.createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const bodyText = Buffer.concat(chunks).toString("utf8");
		received.push({
			method: req.method,
			url: req.url,
			auth: req.headers.authorization,
			contentType: req.headers["content-type"] ?? "",
			bodyText,
		});

		if (req.url === "/v1/stt/transcriptions" && req.method === "POST") {
			res.writeHead(503, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					detail: {
						code: "isolation_unavailable",
						message: "Voice Lock service unavailable",
					},
				}),
			);
			return;
		}
		if (req.url === "/v1/stt/voice-profiles/consent" && req.method === "GET") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ result: FULL_CONSENT }));
			return;
		}
		if (req.url === "/v1/stt/voice-profiles" && req.method === "POST") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ result: makeProfile({ id: "vp_new" }) }));
			return;
		}
		if (req.url === "/v1/stt/voice-profiles/vp_new" && req.method === "PATCH") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					result: makeProfile({
						id: "vp_new",
						label: "Desk Mic",
						sensitivity: "strict",
					}),
				}),
			);
			return;
		}
		if (
			req.url === "/v1/stt/voice-profiles/vp_new/test" &&
			req.method === "POST"
		) {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					result: makeTestResponse({
						profile_id: "vp_new",
						score: 0.84,
						snr_db: 21.3,
					}),
				}),
			);
			return;
		}
		if (
			req.url === "/v1/stt/voice-profiles/vp_err/samples" &&
			req.method === "POST"
		) {
			res.writeHead(422, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					detail: {
						code: "enrollment_low_snr",
						message: "Audio clip has too much background noise.",
					},
				}),
			);
			return;
		}
		if (
			req.url === "/v1/stt/voice-profiles/vp_new" &&
			req.method === "DELETE"
		) {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ result: { deleted: true } }));
			return;
		}
		res.writeHead(404, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ detail: "not found" }));
	});

	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const addr = server.address();
	const baseUrl = `http://127.0.0.1:${addr.port}`;

	// Consent fetch
	const consentRes = await requestDesktopMedia(
		{ op: "voice_profile.consent" },
		null,
		baseUrl,
		"synthetic-bearer",
	);
	assert.equal(consentRes.kind, "json");
	assert.equal(
		parseVoiceProfileConsent(consentRes.body.result)?.consent_version,
		"2026-12-15.v1",
	);

	// 2-clip enrollment
	const clip1 = new Uint8Array([65, 66, 67, 68]); // "ABCD"
	const clip2 = new Uint8Array([69, 70, 71]); // "EFG"
	const combined = new Uint8Array(clip1.length + clip2.length);
	combined.set(clip1, 0);
	combined.set(clip2, clip1.length);
	const enrollRes = await requestDesktopMedia(
		{
			op: "voice_profile.create",
			label: "My Voice",
			sensitivity: "standard",
			consentAccepted: true,
			consentVersion: "2026-12-15.v1",
			parts: [
				{
					fileName: "step1.webm",
					mimeType: "audio/webm",
					byteLength: clip1.length,
				},
				{
					fileName: "step2.webm",
					mimeType: "audio/webm",
					byteLength: clip2.length,
				},
			],
		},
		combined,
		baseUrl,
		"synthetic-bearer",
	);
	assert.equal(enrollRes.kind, "json");
	assert.equal(enrollRes.body.result.id, "vp_new");
	const enrollReq = received.find(
		(r) => r.url === "/v1/stt/voice-profiles" && r.method === "POST",
	);
	assert.ok(enrollReq.bodyText.includes('name="consent_accepted"'));
	assert.ok(enrollReq.bodyText.includes("2026-12-15.v1"));
	assert.ok(enrollReq.bodyText.includes('filename="step1.webm"'));
	assert.ok(enrollReq.bodyText.includes('filename="step2.webm"'));
	assert.ok(enrollReq.bodyText.includes("ABCD"));
	assert.ok(enrollReq.bodyText.includes("EFG"));

	// PATCH update
	const patchRes = await requestDesktopMedia(
		{
			op: "voice_profile.update",
			profileId: "vp_new",
			fields: { label: "Desk Mic", sensitivity: "strict" },
		},
		null,
		baseUrl,
		"synthetic-bearer",
	);
	assert.equal(patchRes.kind, "json");
	assert.equal(patchRes.body.result.label, "Desk Mic");

	// Test Mic
	const testRes = await requestDesktopMedia(
		{
			op: "voice_profile.test",
			profileId: "vp_new",
			fileName: "test.webm",
			mimeType: "audio/webm",
		},
		clip1,
		baseUrl,
		"synthetic-bearer",
	);
	assert.equal(testRes.kind, "json");
	assert.equal(parseVoiceProfileTestResult(testRes.body.result)?.matched, true);

	// Quality rejection preserves refusal code
	const errRes = await requestDesktopMedia(
		{
			op: "voice_profile.add_sample",
			profileId: "vp_err",
			fileName: "noisy.webm",
			mimeType: "audio/webm",
		},
		clip1,
		baseUrl,
		"synthetic-bearer",
	);
	assert.equal(errRes.kind, "error");
	assert.equal(errRes.status, 422);
	assert.equal(errRes.refusal?.code, "enrollment_low_snr");

	// DELETE profile
	const delRes = await requestDesktopMedia(
		{ op: "voice_profile.delete", profileId: "vp_new" },
		null,
		baseUrl,
		"synthetic-bearer",
	);
	assert.equal(delRes.kind, "json");

	// Rejects path traversal id before network call
	const badId = await requestDesktopMedia(
		{ op: "voice_profile.delete", profileId: "../evil" },
		null,
		baseUrl,
		"synthetic-bearer",
	);
	assert.equal(badId.kind, "error");
	assert.equal(badId.status, 422);

	// B1: stt.transcribe hits POST /v1/stt/transcriptions and forwards Voice Lock refusal codes
	const sttRefusal = await requestDesktopMedia(
		{
			op: "stt.transcribe",
			fileName: "take.webm",
			mimeType: "audio/webm",
			fields: {
				composer: "true",
				speaker_isolation: "voiceprint",
				isolation_fail_mode: "closed",
			},
		},
		new Uint8Array([1, 2, 3, 4]),
		baseUrl,
		"synthetic-bearer",
	);
	assert.equal(sttRefusal.kind, "error");
	assert.equal(sttRefusal.status, 503);
	assert.equal(sttRefusal.refusal?.code, "isolation_unavailable");
	const sttReq = received.find((r) => r.url === "/v1/stt/transcriptions");
	assert.ok(sttReq, "stt.transcribe routed to POST /v1/stt/transcriptions");
	assert.equal(sttReq.method, "POST");
	assert.ok(sttReq.bodyText.includes('name="composer"\r\n\r\ntrue'));
});

// ---------------------------------------------------------------------------
// 4. Rendered VoiceLockCard + 2-Step Consent-Bound Calibration + Test Mic
// ---------------------------------------------------------------------------

function makeVoiceLockSettings(overrides = {}) {
	return [
		{
			key: VOICE_LOCK_SETTING_KEYS.mode,
			value: overrides.mode ?? "off",
		},
		{
			key: VOICE_LOCK_SETTING_KEYS.sensitivity,
			value: overrides.sensitivity ?? "standard",
		},
		{
			key: VOICE_LOCK_SETTING_KEYS.profileId,
			value: overrides.profileId ?? "default",
		},
		{
			key: VOICE_LOCK_SETTING_KEYS.failMode,
			value: overrides.failMode ?? "degraded_passthrough",
		},
	];
}

function installFakeMic() {
	const prevMediaDevices = globalThis.navigator?.mediaDevices;
	const prevRecorder = globalThis.MediaRecorder;
	const constraintsSeen = [];
	const fakeTrack = { stop() {} };
	const fakeStream = { getTracks: () => [fakeTrack] };
	Object.defineProperty(globalThis.navigator, "mediaDevices", {
		configurable: true,
		value: {
			getUserMedia: async (constraints) => {
				constraintsSeen.push(constraints);
				return fakeStream;
			},
		},
	});
	globalThis.MediaRecorder = class FakeMediaRecorder {
		static isTypeSupported() {
			return true;
		}
		constructor(stream) {
			this.stream = stream;
			this.state = "inactive";
			this.mimeType = "audio/webm";
			this.ondataavailable = null;
			this.onstop = null;
		}
		start() {
			this.state = "recording";
		}
		stop() {
			if (this.state === "inactive") return;
			this.state = "inactive";
			queueMicrotask(() => {
				this.ondataavailable?.({
					data: new Blob([new Uint8Array([1, 2, 3, 4, 5, 6])], {
						type: "audio/webm",
					}),
				});
				this.onstop?.();
			});
		}
	};
	return {
		constraintsSeen,
		restore() {
			Object.defineProperty(globalThis.navigator, "mediaDevices", {
				configurable: true,
				value: prevMediaDevices,
			});
			globalThis.MediaRecorder = prevRecorder;
		},
	};
}

async function flush(turns = 4) {
	for (let i = 0; i < turns; i += 1) {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	}
}

test("VoiceLockCard edits registry settings, runs server-consent 2-step calibration, handles rejections, and runs live Test Mic", async (t) => {
	const mic = installFakeMic();
	t.after(() => mic.restore());

	const edits = [];
	const mediaOps = [];
	let profiles = [];
	let enrollAttempt = 0;
	let consentCalls = 0;

	const prevReq = globalThis.window.api.desktop.request;
	const prevMedia = globalThis.window.api.desktop.media;
	t.after(() => {
		globalThis.window.api.desktop.request = prevReq;
		globalThis.window.api.desktop.media = prevMedia;
	});

	let currentSettings = makeVoiceLockSettings({ mode: "off" });
	globalThis.window.api.desktop.request = async (req) => {
		if (req.op === "settings.edit") {
			edits.push({ key: req.key, value: req.value });
			currentSettings = currentSettings.map((row) =>
				row.key === req.key ? { ...row, value: req.value } : row,
			);
			return { status: 200, body: { status: 200, result: {} } };
		}
		return { status: 200, body: { status: 200, result: {} } };
	};

	globalThis.window.api.desktop.media = async (op) => {
		mediaOps.push(op);
		if (op.op === "voice_profile.list") {
			return { status: 200, kind: "json", body: { result: { profiles } } };
		}
		if (op.op === "voice_profile.consent") {
			consentCalls += 1;
			return {
				status: 200,
				kind: "json",
				body: {
					result: {
						...FULL_CONSENT,
						consent_version: `2026-12-15.v${consentCalls}`,
					},
				},
			};
		}
		if (op.op === "voice_profile.create") {
			enrollAttempt += 1;
			if (enrollAttempt === 1) {
				return {
					status: 422,
					kind: "error",
					detail: "Too much noise in recording",
					refusal: { code: "enrollment_low_snr" },
				};
			}
			const created = makeProfile();
			profiles = [created];
			return { status: 200, kind: "json", body: { result: created } };
		}
		if (op.op === "voice_profile.test") {
			return {
				status: 200,
				kind: "json",
				body: { result: makeTestResponse() },
			};
		}
		if (op.op === "voice_profile.delete") {
			profiles = [];
			return { status: 200, kind: "json", body: { result: { deleted: true } } };
		}
		return { status: 404, kind: "error", detail: "unknown" };
	};

	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => {
			root.unmount();
		});
		client.clear();
		container.remove();
	});

	const renderCard = async () => {
		await act(async () => {
			root.render(
				createElement(
					QueryClientProvider,
					{ client },
					createElement(VoiceLockCard, {
						settings: currentSettings,
						hasRadientSession: true,
						onSettingsChanged: async () => {},
						modalStepAdvanceDelayMs: 0,
						modalRetryRearmDelayMs: 0,
					}),
				),
			);
		});
		await flush();
	};
	await renderCard();

	// Mode selector binds to stt.voice_lock.mode (segmented radio buttons)
	const firstSpeakerBtn = container.querySelector(
		'[data-voice-lock-mode-option="first_speaker"]',
	);
	assert.ok(firstSpeakerBtn);
	await act(async () => {
		firstSpeakerBtn.click();
	});
	await flush();
	await renderCard();
	assert.deepEqual(edits[0], {
		key: "stt.voice_lock.mode",
		value: "first_speaker",
	});

	// Sensitivity binds to stt.voice_lock.sensitivity (visible once mode !== "off")
	const strictBtn = container.querySelector(
		'[data-voice-lock-sensitivity="strict"]',
	);
	assert.ok(strictBtn);
	await act(async () => {
		strictBtn.click();
	});
	await flush();
	await renderCard();
	assert.deepEqual(edits[1], {
		key: "stt.voice_lock.sensitivity",
		value: "strict",
	});

	// Fail-mode toggle inside Advanced options disclosure: best-effort default
	// shows no badge and sits FIRST; opting into Strict ("closed") shows the
	// Strict badge on the Advanced summary and persists stt.voice_lock.fail_mode.
	const advancedToggle = container.querySelector(
		"[data-voice-lock-advanced-toggle]",
	);
	assert.ok(advancedToggle, "Advanced options disclosure toggle rendered");
	assert.equal(
		container.querySelector("[data-voice-lock-strict-badge]"),
		null,
		"default best-effort mode must not show Strict badge",
	);
	await act(async () => {
		advancedToggle.click();
	});
	await flush();
	const failModeLabels = Array.from(
		container.querySelectorAll("[data-voice-lock-fail-mode]"),
	);
	assert.deepEqual(
		failModeLabels.map((el) => el.getAttribute("data-voice-lock-fail-mode")),
		["degraded_passthrough", "closed"],
		"Best effort (recommended) renders first, Strict (fail closed) second",
	);
	const degradedInput = container.querySelector(
		'[data-voice-lock-fail-mode="degraded_passthrough"] input[type="radio"]',
	);
	const closedInput = container.querySelector(
		'[data-voice-lock-fail-mode="closed"] input[type="radio"]',
	);
	assert.ok(degradedInput);
	assert.ok(closedInput);
	assert.equal(degradedInput.checked, true);
	assert.equal(closedInput.checked, false);
	await act(async () => {
		closedInput.click();
	});
	await flush();
	await renderCard();
	assert.deepEqual(edits[2], {
		key: "stt.voice_lock.fail_mode",
		value: "closed",
	});
	const strictBadge = container.querySelector("[data-voice-lock-strict-badge]");
	assert.ok(strictBadge, "Strict badge appears when opted out of default");
	assert.ok(strictBadge.textContent.includes("Strict"));
	await act(async () => {
		degradedInput.click();
	});
	await flush();
	await renderCard();
	assert.deepEqual(edits[3], {
		key: "stt.voice_lock.fail_mode",
		value: "degraded_passthrough",
	});
	assert.equal(
		container.querySelector("[data-voice-lock-strict-badge]"),
		null,
		"Strict badge disappears when restored to default best-effort mode",
	);

	// Open 2-step guided walkthrough modal -> fetches server consent without touching mic
	const calibrateBtn = container.querySelector("[data-voice-lock-calibrate]");
	assert.ok(calibrateBtn);
	await act(async () => {
		calibrateBtn.click();
	});
	await flush();

	assert.equal(
		mic.constraintsSeen.length,
		0,
		"B4: getUserMedia MUST NOT be called before explicit consent + CTA click",
	);

	const disclosureEl = document.body.querySelector("[data-voice-lock-consent]");
	assert.ok(disclosureEl, "server disclosure box is rendered");
	assert.ok(
		disclosureEl.textContent.includes(FULL_CONSENT.disclosure.summary),
		"verbatim disclosure summary visible immediately",
	);
	// Expand Disclosure to inspect all 5 remaining verbatim server clauses
	const termsToggle = document.body.querySelector(
		"[data-voice-lock-consent-details] button",
	);
	assert.ok(termsToggle, "consent terms disclosure trigger rendered");
	await act(async () => {
		termsToggle.click();
	});
	await flush();
	assert.ok(
		disclosureEl.textContent.includes("SERVER_STORAGE_DISCLOSURE_EXACT"),
	);
	assert.ok(
		disclosureEl.textContent.includes("SERVER_SCRATCH_DISCLOSURE_EXACT"),
	);
	assert.ok(disclosureEl.textContent.includes("SERVER_VENDOR_RETENTION_EXACT"));

	// Continue CTA stays disabled until explicit consent opt-in
	const continueBtn = document.body.querySelector(
		"[data-voice-lock-consent-continue]",
	);
	assert.ok(continueBtn);
	assert.equal(continueBtn.disabled, true);

	// Accept consent checkbox -> Continue CTA enables, still 0 getUserMedia calls
	const checkbox = document.body.querySelector(
		"[data-voice-lock-consent-checkbox]",
	);
	assert.ok(checkbox);
	await act(async () => {
		checkbox.click();
	});
	await flush();
	assert.equal(continueBtn.disabled, false);
	assert.equal(
		mic.constraintsSeen.length,
		0,
		"B4: checking consent alone does not open mic before clicking start CTA",
	);

	// Click "Agree and start listening" -> enters Step 1 and acquires mic
	await act(async () => {
		continueBtn.click();
	});
	await flush();
	assert.equal(
		document.body
			.querySelector("[data-voice-lock-calibration-modal]")
			?.getAttribute("data-voice-lock-step"),
		"step1",
	);
	assert.ok(
		document.body.querySelector("[data-voice-lock-waveform]"),
		"live waveform rendered on Step 1",
	);
	assert.ok(
		document.body
			.querySelector("[data-voice-lock-phrase]")
			?.textContent.includes("morning schedule"),
		"Step 1 hero spoken phrase displayed",
	);

	// Complete Step 1 -> advances to Step 2
	await act(async () => {
		document.body.querySelector("[data-voice-lock-done-speaking]").click();
	});
	await flush(6);
	assert.equal(
		document.body
			.querySelector("[data-voice-lock-calibration-modal]")
			?.getAttribute("data-voice-lock-step"),
		"step2",
	);
	assert.ok(
		document.body
			.querySelector("[data-voice-lock-phrase]")
			?.textContent.includes("Summarize the notes"),
		"Step 2 hero spoken phrase displayed",
	);

	// Complete Step 2 -> first submit triggers enrollment_low_snr -> friendly retry coaching shown
	await act(async () => {
		document.body.querySelector("[data-voice-lock-done-speaking]").click();
	});
	await flush(6);

	const errBanner = document.body.querySelector(
		'[data-voice-lock-error="enrollment_low_snr"]',
	);
	assert.ok(errBanner, "friendly low-SNR retry message displayed");
	assert.match(errBanner.textContent, RE_LOW_SNR);

	// Re-speak Step 2 -> second submit succeeds -> enters Done stage & auto-activates Voice Lock!
	await act(async () => {
		document.body.querySelector("[data-voice-lock-done-speaking]").click();
	});
	await flush(8);
	await renderCard();

	assert.equal(
		document.body
			.querySelector("[data-voice-lock-calibration-modal]")
			?.getAttribute("data-voice-lock-step"),
		"done",
	);
	// Dismiss Done screen
	await act(async () => {
		document.body.querySelector("[data-voice-lock-done]").click();
	});
	await flush();

	const enrollOp = mediaOps.findLast((m) => m.op === "voice_profile.create");
	assert.equal(enrollOp.consentAccepted, true);
	assert.equal(enrollOp.consentVersion, "2026-12-15.v1");
	assert.equal(enrollOp.parts.length, 2);

	// Auto-activated stt.voice_lock.mode = "voiceprint" AND profile_id on enroll success!
	assert.ok(
		edits.some(
			(e) => e.key === "stt.voice_lock.mode" && e.value === "voiceprint",
		),
		"Enrolling automatically switches stt.voice_lock.mode to voiceprint",
	);
	assert.ok(
		edits.some(
			(e) =>
				e.key === "stt.voice_lock.profile_id" && e.value === "vp_calibrated",
		),
		"Enrolling persists stt.voice_lock.profile_id",
	);

	// Verify RFC §10.2 audio constraints were passed to getUserMedia
	assert.deepEqual(mic.constraintsSeen[0], {
		audio: VOICE_LOCK_AUDIO_CONSTRAINTS,
	});

	// Active profile summary is now shown
	const profileBox = container.querySelector("[data-voice-lock-profile]");
	assert.ok(profileBox?.textContent.includes("My Voice"));
	assert.ok(profileBox?.textContent.includes("2 samples"));

	// Live Test Mic panel: record -> stop -> displays matched green meter + score/threshold/SNR
	const testMicBtn = container.querySelector("[data-voice-lock-test-mic]");
	assert.ok(testMicBtn);
	await act(async () => {
		testMicBtn.click();
	});
	await flush();
	assert.ok(
		container.querySelector("[data-voice-lock-waveform]"),
		"compact waveform rendered inside live Test Mic strip",
	);
	await act(async () => {
		testMicBtn.click();
	});
	await flush();

	const testResultEl = container.querySelector(
		'[data-voice-lock-test-result="matched"]',
	);
	assert.ok(testResultEl, "matched Test Mic result rendered");
	assert.ok(testResultEl.textContent.includes("0.88"));
	assert.ok(testResultEl.textContent.includes("0.65"));
	assert.ok(testResultEl.textContent.includes("24.5"));
	const matchBar = container.querySelector("[data-voice-lock-match-bar]");
	assert.equal(matchBar.getAttribute("role"), "meter");
	assert.equal(matchBar.getAttribute("aria-valuenow"), "88");
	// D6: logical-origin RTL-safe double-stroke threshold marker (no raw `left`)
	const marker = container.querySelector("[data-voice-lock-threshold-marker]");
	assert.ok(marker, "threshold marker rendered");
	assert.equal(marker.style.left, "");
	assert.equal(marker.style.insetInlineStart, "65%");
	assert.ok(marker.className.includes("bg-surface"));

	// Delete Profile (two-step confirmation: D8 named destructive action + safe Cancel focus + M4 profile_id & mode reset)
	const deleteBtn = container.querySelector("[data-voice-lock-delete]");
	await act(async () => {
		deleteBtn.click();
	});
	await flush();
	const confirmDeleteBtn = container.querySelector(
		"[data-voice-lock-confirm-delete]",
	);
	const cancelDeleteBtn = container.querySelector(
		"[data-voice-lock-cancel-delete]",
	);
	assert.equal(confirmDeleteBtn.textContent, "Delete profile");
	assert.equal(document.activeElement, cancelDeleteBtn);
	await act(async () => {
		confirmDeleteBtn.click();
	});
	await flush();
	assert.ok(
		mediaOps.some(
			(m) => m.op === "voice_profile.delete" && m.profileId === "vp_calibrated",
		),
	);
	assert.ok(
		edits.some(
			(e) => e.key === "stt.voice_lock.profile_id" && e.value === "default",
		),
		"M4: deleting active profile resets stt.voice_lock.profile_id to default",
	);
	assert.ok(
		edits.some((e) => e.key === "stt.voice_lock.mode" && e.value === "off"),
		"Deleting the last active profile resets stt.voice_lock.mode to off",
	);

	// VoiceLock config parser defaults omitted settings to best-effort and fails
	// closed on malformed fail_mode values (S-7).
	assert.deepEqual(voiceLockConfigFromSettings([]), {
		mode: "off",
		sensitivity: "standard",
		profileId: "default",
		failMode: "degraded_passthrough",
	});
	assert.deepEqual(
		voiceLockConfigFromSettings([
			{ key: VOICE_LOCK_SETTING_KEYS.failMode, value: "allow_all" },
		]),
		{
			mode: "off",
			sensitivity: "standard",
			profileId: "default",
			failMode: "closed",
		},
	);
	assert.equal(parseVoiceProfileList({ profiles: "bad" }), null);
	assert.equal(
		new VoiceProfileRequestError(
			409,
			"stale",
			undefined,
			"consent_version_stale",
		).refusalCode,
		"consent_version_stale",
	);
});

// ---------------------------------------------------------------------------
// 5. Wave-1 regression tests (D1/M2, M1/D4/D9, D3, M3 cold-start, M4/D6/D7/I4)
// ---------------------------------------------------------------------------

test("D1/M2: late getUserMedia grant after unmount or modal dismiss stops tracks without recording or uploading", async (t) => {
	const prevMediaDevices = globalThis.navigator?.mediaDevices;
	const prevRecorder = globalThis.MediaRecorder;
	const prevMedia = globalThis.window.api.desktop.media;

	let pendingResolve = null;
	let trackStops = 0;
	let recorderConstructed = 0;
	const testCalls = [];

	Object.defineProperty(globalThis.navigator, "mediaDevices", {
		configurable: true,
		value: {
			getUserMedia: () =>
				new Promise((resolve) => {
					pendingResolve = resolve;
				}),
		},
	});
	globalThis.MediaRecorder = class TrackingRecorder {
		static isTypeSupported() {
			return true;
		}
		constructor() {
			recorderConstructed += 1;
			this.state = "inactive";
		}
		start() {
			this.state = "recording";
		}
		stop() {
			this.state = "inactive";
		}
	};
	globalThis.window.api.desktop.media = async (op) => {
		if (op.op === "voice_profile.list") {
			return {
				status: 200,
				kind: "json",
				body: { result: { profiles: [makeProfile()] } },
			};
		}
		if (op.op === "voice_profile.consent") {
			return { status: 200, kind: "json", body: { result: FULL_CONSENT } };
		}
		if (op.op === "voice_profile.test" || op.op === "voice_profile.create") {
			testCalls.push(op.op);
			return {
				status: 200,
				kind: "json",
				body: { result: makeTestResponse() },
			};
		}
		return { status: 200, kind: "json", body: { result: {} } };
	};
	t.after(() => {
		Object.defineProperty(globalThis.navigator, "mediaDevices", {
			configurable: true,
			value: prevMediaDevices,
		});
		globalThis.MediaRecorder = prevRecorder;
		globalThis.window.api.desktop.media = prevMedia;
	});

	// Case A: unmount VoiceLockCard while Test Mic getUserMedia is pending
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => {
			root.unmount();
		});
		client.clear();
		container.remove();
	});

	await act(async () => {
		root.render(
			createElement(
				QueryClientProvider,
				{ client },
				createElement(VoiceLockCard, {
					settings: makeVoiceLockSettings({ mode: "voiceprint" }),
					hasRadientSession: true,
					onSettingsChanged: async () => {},
				}),
			),
		);
	});
	await flush();

	const testMicBtn = container.querySelector("[data-voice-lock-test-mic]");
	assert.ok(testMicBtn);
	await act(async () => {
		testMicBtn.click();
	});
	assert.ok(pendingResolve, "getUserMedia is pending");

	// Unmount Settings card before permission prompt resolves
	await act(async () => {
		root.unmount();
	});
	const lateTrack = {
		stop() {
			trackStops += 1;
		},
	};
	await act(async () => {
		pendingResolve({ getTracks: () => [lateTrack] });
	});
	await flush();

	assert.equal(trackStops, 1, "late mic track stopped immediately");
	assert.equal(
		recorderConstructed,
		0,
		"MediaRecorder never constructed after unmount",
	);
	assert.deepEqual(
		testCalls,
		[],
		"voice_profile.test never called after unmount",
	);

	// Case B: dismiss calibration modal while Step 1 getUserMedia is pending
	pendingResolve = null;
	const modalRoot = createRoot(container);
	t.after(async () => {
		await act(async () => {
			modalRoot.unmount();
		});
	});
	const renderModal = async (open) => {
		await act(async () => {
			modalRoot.render(
				createElement(VoiceLockCalibrationModal, {
					open,
					mode: "enroll",
					defaultSensitivity: "standard",
					onOpenChange: () => {},
					onSuccess: () => {},
				}),
			);
		});
		await flush();
	};
	await renderModal(true);
	await act(async () => {
		document.body.querySelector("[data-voice-lock-consent-checkbox]").click();
	});
	await flush();
	await act(async () => {
		document.body.querySelector("[data-voice-lock-consent-continue]").click();
	});
	assert.ok(pendingResolve, "modal getUserMedia is pending");

	await renderModal(false);
	await act(async () => {
		pendingResolve({ getTracks: () => [lateTrack] });
	});
	await flush();

	assert.equal(trackStops, 2, "modal late mic track stopped immediately");
	assert.equal(
		recorderConstructed,
		0,
		"MediaRecorder never started after modal close",
	);
	assert.deepEqual(testCalls, [], "voice_profile.create never called");
});

test("M1/D4/D9/D1: consent_version_stale returns to consent with disclosure open and retains both clips for instant re-save", async (t) => {
	const mic = installFakeMic();
	const prevMedia = globalThis.window.api.desktop.media;
	let consentCalls = 0;
	let createCalls = 0;
	const versionsSent = [];
	globalThis.window.api.desktop.media = async (op) => {
		if (op.op === "voice_profile.consent") {
			consentCalls += 1;
			return {
				status: 200,
				kind: "json",
				body: {
					result: {
						...FULL_CONSENT,
						consent_version: `2026-12-16.v${consentCalls}`,
					},
				},
			};
		}
		if (op.op === "voice_profile.create") {
			createCalls += 1;
			versionsSent.push(op.consentVersion);
			if (createCalls === 1) {
				return {
					status: 409,
					kind: "error",
					detail: "Consent version stale",
					refusal: { code: "consent_version_stale" },
				};
			}
			return {
				status: 200,
				kind: "json",
				body: { result: makeProfile({ consent_version: op.consentVersion }) },
			};
		}
		return { status: 200, kind: "json", body: { result: {} } };
	};
	t.after(() => {
		mic.restore();
		globalThis.window.api.desktop.media = prevMedia;
	});

	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => {
			root.unmount();
		});
		container.remove();
	});

	await act(async () => {
		root.render(
			createElement(VoiceLockCalibrationModal, {
				open: true,
				mode: "enroll",
				defaultSensitivity: "standard",
				stepAdvanceDelayMs: 0,
				retryRearmDelayMs: 0,
				onOpenChange: () => {},
				onSuccess: () => {},
			}),
		);
	});
	await flush();

	// D4: viewport-bounded dialog panel
	const dialogEl = document.body.querySelector(
		"[data-voice-lock-calibration-modal]",
	);
	assert.ok(dialogEl.className.includes("max-h-[calc(100vh-2rem)]"));
	assert.ok(dialogEl.className.includes("overflow-hidden"));

	const checkbox = document.body.querySelector(
		"[data-voice-lock-consent-checkbox]",
	);
	await act(async () => {
		checkbox.click();
	});
	await flush();
	await act(async () => {
		document.body.querySelector("[data-voice-lock-consent-continue]").click();
	});
	await flush();

	// Record Step 1 and Step 2 -> submits -> 409 consent_version_stale
	await act(async () => {
		document.body.querySelector("[data-voice-lock-done-speaking]").click();
	});
	await flush(6);
	await act(async () => {
		document.body.querySelector("[data-voice-lock-done-speaking]").click();
	});
	await flush(6);

	assert.equal(consentCalls, 2, "stale consent triggered refresh");
	assert.equal(
		document.body
			.querySelector("[data-voice-lock-calibration-modal]")
			?.getAttribute("data-voice-lock-step"),
		"consent",
		"returns to consent stage on consent_version_stale",
	);
	const staleAlert = document.body.querySelector(
		'[data-voice-lock-error="consent_version_stale"]',
	);
	assert.ok(
		staleAlert,
		"M1/D9: consent_version_stale alert banner stays visible after consent reload",
	);
	assert.ok(staleAlert.textContent.includes("Privacy disclosure updated"));
	// Terms disclosure is auto-opened on stale consent return
	const disclosureBox = document.body.querySelector(
		"[data-voice-lock-consent]",
	);
	assert.ok(
		disclosureBox?.textContent.includes("SERVER_STORAGE_DISCLOSURE_EXACT"),
		"full disclosure terms auto-expanded after consent_version_stale",
	);
	// Primary CTA reflects retained clips ("Agree and save voiceprint")
	const saveContinue = document.body.querySelector(
		"[data-voice-lock-consent-continue]",
	);
	assert.ok(saveContinue?.textContent.includes("Agree and save voiceprint"));
	assert.equal(saveContinue.disabled, true);

	// Re-accept checkbox and click CTA -> submits immediately with v2 and retained clips!
	await act(async () => {
		document.body.querySelector("[data-voice-lock-consent-checkbox]").click();
	});
	await flush();
	await act(async () => {
		saveContinue.click();
	});
	await flush(6);
	assert.deepEqual(versionsSent, ["2026-12-16.v1", "2026-12-16.v2"]);
	assert.equal(
		document.body
			.querySelector("[data-voice-lock-calibration-modal]")
			?.getAttribute("data-voice-lock-step"),
		"done",
	);
});

test("D3 & M3 cold-start: useDraftDictation paints degraded warnings before insertion but inserts short clips quietly without waiting", async (t) => {
	const mic = installFakeMic();
	const prevReq = globalThis.window.api.desktop.request;
	const prevMedia = globalThis.window.api.desktop.media;
	const prevRaf = globalThis.window.requestAnimationFrame;
	const prevCancelRaf = globalThis.window.cancelAnimationFrame;

	// Controlled rAF queue to observe frame-by-frame DOM state (D3).
	const rafQueue = new Map();
	let nextRafId = 1;
	globalThis.window.requestAnimationFrame = (cb) => {
		const id = nextRafId++;
		rafQueue.set(id, cb);
		return id;
	};
	globalThis.window.cancelAnimationFrame = (id) => {
		rafQueue.delete(id);
	};
	const stepFrame = async () => {
		const batch = [...rafQueue.entries()];
		rafQueue.clear();
		await act(async () => {
			for (const [, cb] of batch) cb(performance.now());
		});
	};

	const seenOps = [];
	globalThis.window.api.desktop.request = async (req) => {
		if (req.op === "settings.list") {
			return {
				status: 200,
				body: {
					result: {
						settings: makeVoiceLockSettings({
							mode: "voiceprint",
							failMode: "degraded_passthrough",
						}),
					},
				},
			};
		}
		return { status: 200, body: { result: {} } };
	};
	let degradedReason;
	globalThis.window.api.desktop.media = async (op) => {
		seenOps.push(op);
		return {
			status: 200,
			kind: "json",
			body: {
				status: 200,
				result: {
					text: degradedReason ? "yes" : "unfiltered staged words",
					provider: "radient",
					status: "completed",
					speaker_isolation: {
						applied: false,
						mode: "voiceprint",
						outcome: "degraded_passthrough",
						degraded: true,
						degraded_reason: degradedReason,
						speakers_detected: 1,
						target_speakers_kept: [],
						target_confidence: null,
						background_words_filtered: 0,
					},
				},
			},
		};
	};
	t.after(() => {
		mic.restore();
		globalThis.window.api.desktop.request = prevReq;
		globalThis.window.api.desktop.media = prevMedia;
		resetVoiceLockConfigForTest();
	});

	resetVoiceLockConfigForTest();
	const inserted = [];
	let apiRef = null;
	function Harness() {
		const d = useDraftDictation({
			id: "ask-cold-start",
			canRecord: true,
			onTranscript: (text) => inserted.push(text),
		});
		apiRef = d;
		return createElement(
			"div",
			null,
			d.voiceLockNotice
				? createElement(
						"div",
						{
							"data-voice-lock-notice": d.voiceLockNotice.kind,
							role: "alert",
						},
						d.voiceLockNotice.message,
					)
				: null,
		);
	}

	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => {
			root.unmount();
		});
		container.remove();
		// Unmount aborts pending warning frames, even when an assertion failed.
		globalThis.window.requestAnimationFrame = prevRaf;
		globalThis.window.cancelAnimationFrame = prevCancelRaf;
	});

	await act(async () => {
		root.render(createElement(Harness));
	});
	await flush();

	// M3: cold-start mount hydrated Voice Lock config from daemon settings.
	assert.equal(getVoiceLockConfig().mode, "voiceprint");
	assert.equal(getVoiceLockConfig().failMode, "degraded_passthrough");

	// Cross the recorder's minimum clip duration without running the paint queue.
	let now = performance.now();
	t.mock.method(performance, "now", () => now);
	const dictate = async () => {
		await act(async () => {
			await apiRef.start();
		});
		now += 500;
		await act(async () => apiRef.confirm());
		await flush();
	};
	const before = toast.getHistory().length;
	await dictate();

	// B1: draft dictation routed through stt.transcribe with composer="true".
	assert.equal(seenOps[0]?.op, "stt.transcribe");
	assert.equal(seenOps[0]?.fields?.composer, "true");

	// D3 intermediate warning-only frame (Frame 1): warning banner IS painted, text NOT yet inserted!
	const bannerFrame1 = container.querySelector(
		'[data-voice-lock-notice="warning"]',
	);
	assert.ok(bannerFrame1, "Frame 1: persistent warning banner is mounted");
	assert.deepEqual(
		toast
			.getHistory()
			.slice(before)
			.map(({ type, title }) => [type, title]),
		[["warning", bannerFrame1.textContent]],
	);
	assert.deepEqual(
		inserted,
		[],
		"Frame 1: unfiltered text MUST NOT be inserted before warning paints",
	);

	// Advance frame 1 -> still warning-only (queues frame 2 after browser paint)
	await stepFrame();
	assert.deepEqual(
		inserted,
		[],
		"After rAF 1: still waiting for painted warning frame before inserting",
	);

	// Advance frame 2 -> unfiltered text commits while warning remains visible
	await stepFrame();
	await flush(2);
	assert.deepEqual(inserted, ["unfiltered staged words"]);
	assert.ok(
		container.querySelector('[data-voice-lock-notice="warning"]'),
		"Warning banner stays visible after text commits",
	);

	for (const reason of ["insufficient_audio", "low_confidence_short_audio"]) {
		degradedReason = reason;
		const count = inserted.length;
		await dictate();
		assert.equal(
			container.querySelector("[data-voice-lock-notice]")?.textContent,
			undefined,
			reason,
		);
		assert.deepEqual(toast.getHistory().slice(before + 1), [], reason);
		assert.deepEqual(inserted.slice(count), ["yes"], reason);
		assert.equal(rafQueue.size, 0, "no warning paint wait");
	}
});

test("M4/D6/D7/I4: signed-out/older-daemon gating, 403 error alert, live WebAudio RMS meter, and locale formatting", async (t) => {
	const mic = installFakeMic();
	const prevMedia = globalThis.window.api.desktop.media;
	const prevAudioCtx = globalThis.AudioContext;

	let listStatus = 403;
	globalThis.window.api.desktop.media = async (op) => {
		if (op.op === "voice_profile.list") {
			if (listStatus === 403) {
				return {
					status: 403,
					kind: "error",
					detail: "Personal sign-in required",
					refusal: { code: "personal_auth_required" },
				};
			}
			return {
				status: 200,
				kind: "json",
				body: { result: { profiles: [makeProfile()] } },
			};
		}
		if (op.op === "voice_profile.test") {
			return {
				status: 200,
				kind: "json",
				body: { result: makeTestResponse() },
			};
		}
		return { status: 200, kind: "json", body: { result: {} } };
	};
	globalThis.AudioContext = class FakeAudioContext {
		constructor() {
			this.state = "running";
		}
		createAnalyser() {
			return {
				fftSize: 1024,
				getFloatTimeDomainData(buf) {
					buf.fill(0.15);
				},
			};
		}
		createMediaStreamSource() {
			return { connect() {} };
		}
		async close() {
			this.state = "closed";
		}
	};
	t.after(() => {
		mic.restore();
		globalThis.window.api.desktop.media = prevMedia;
		globalThis.AudioContext = prevAudioCtx;
		setLocale("en");
	});

	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => {
			root.unmount();
		});
		client.clear();
		container.remove();
	});

	// M4: signed out + older daemon (settings: []) disables controls and shows sign-in guidance
	await act(async () => {
		root.render(
			createElement(
				QueryClientProvider,
				{ client },
				createElement(VoiceLockCard, {
					settings: [],
					hasRadientSession: false,
					onSettingsChanged: async () => {},
				}),
			),
		);
	});
	await flush();
	assert.equal(
		container.querySelector('[data-voice-lock-mode-option="voiceprint"]')
			.disabled,
		true,
	);
	assert.equal(
		container.querySelector("[data-voice-lock-calibrate]").disabled,
		true,
	);
	assert.ok(
		!container.textContent.includes("No voice profile calibrated yet"),
		"signed-out card does not falsely claim empty profile list",
	);

	// D7: 403 error from profile list renders retryable alert, not empty state
	await act(async () => {
		root.render(
			createElement(
				QueryClientProvider,
				{ client },
				createElement(VoiceLockCard, {
					settings: makeVoiceLockSettings({ mode: "voiceprint" }),
					hasRadientSession: true,
					onSettingsChanged: async () => {},
				}),
			),
		);
	});
	await flush();
	assert.ok(
		container.querySelector("[data-voice-lock-profiles-error]"),
		"D7: 403 renders error alert",
	);
	assert.ok(
		!container.textContent.includes("No voice profile calibrated yet"),
		"D7: 403 never renders empty-profile state",
	);

	// Retry succeeds -> D6 live WebAudio RMS meter + I4 French decimal comma formatting
	listStatus = 200;
	await act(async () => {
		container.querySelector("[data-voice-lock-profiles-retry]").click();
	});
	await flush();

	const testMicBtn = container.querySelector("[data-voice-lock-test-mic]");
	await act(async () => {
		testMicBtn.click();
	});
	await new Promise((r) => setTimeout(r, 90));
	await flush(2);
	const micBar = container.querySelector("[data-voice-lock-mic-level-bar]");
	assert.ok(micBar, "D6: live RMS mic level bar rendered while recording");
	assert.equal(micBar.getAttribute("aria-label"), "Microphone input level");
	assert.ok(
		Number(micBar.getAttribute("aria-valuenow")) > 0,
		"D6: live WebAudio RMS level updated > 0",
	);

	// Stop -> run Test Mic in French locale to verify I4 decimal commas
	setLocale("fr");
	await act(async () => {
		testMicBtn.click();
	});
	await flush();
	const frResult = container.querySelector(
		'[data-voice-lock-test-result="matched"]',
	);
	assert.ok(frResult);
	assert.ok(
		frResult.textContent.includes("0,88") &&
			frResult.textContent.includes("0,65") &&
			frResult.textContent.includes("24,5"),
		`I4: French locale formats decimals with commas (got: ${frResult.textContent})`,
	);
});

// ---------------------------------------------------------------------------
// 6. Zero client-side ML weights / runtime dependencies guard
// ---------------------------------------------------------------------------

test("VoiceLockCard Computer.app mic sample capture: capability gating, record/stop/upload, unmount cancel, and permission error", async (t) => {
	const prevMedia = globalThis.window.api.desktop.media;
	const prevComputer = globalThis.window.api.computer;

	const uploadedSamples = [];
	const sampleRequests = [];
	let profileSampleCount = 2;
	let computerStatus = {
		available: true,
		running: true,
		stagedPath: "/Applications/Local Operator Computer.app",
		bundledPath: null,
		instanceId: "inst-vl-1",
		appVersion: "0.76.18",
		platform: "darwin",
		arch: "arm64",
		capabilities: ["ax", "hud", "voice"], // no voice_sample initially
		permissions: {
			accessibility: "granted",
			screen_recording: "granted",
			microphone: "granted",
			input: "granted",
		},
		listening: false,
		captureTier: 0,
		activeLeaseSessionId: null,
		shortcut: {
			enabled: false,
			value: "",
			display: "",
			status: "unavailable",
			deliveryVerified: false,
		},
	};
	let statusListener = null;
	let sampleMode = "ok";

	const sampleWavB64 = Buffer.from(
		"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00",
		"latin1",
	).toString("base64");

	globalThis.window.api.desktop.media = async (op, body) => {
		if (op.op === "voice_profile.list") {
			return {
				status: 200,
				kind: "json",
				body: {
					result: {
						profiles: [makeProfile({ vector_count: profileSampleCount })],
					},
				},
			};
		}
		if (op.op === "voice_profile.add_sample") {
			uploadedSamples.push({ op, body });
			profileSampleCount += 1;
			return {
				status: 200,
				kind: "json",
				body: {
					result: {
						profile: makeProfile({ vector_count: profileSampleCount }),
					},
				},
			};
		}
		return { status: 200, kind: "json", body: { result: {} } };
	};

	globalThis.window.api.computer = {
		getStatus: async () => computerStatus,
		onStatusChanged: (cb) => {
			statusListener = cb;
			return () => {
				if (statusListener === cb) statusListener = null;
			};
		},
		voiceSample: async (req) => {
			sampleRequests.push(req);
			if (req.action === "start") {
				if (sampleMode === "permission_denied") {
					return {
						ok: false,
						recording: false,
						errorCode: "permission_denied",
						message: "Microphone permission required",
					};
				}
				return {
					ok: true,
					recording: true,
					sampleId: "comp-sample-1",
				};
			}
			if (req.action === "stop") {
				return {
					ok: true,
					recording: false,
					sampleId: req.sampleId,
					cancelled: false,
					audioB64: sampleWavB64,
					sampleRate: 16000,
					durationMs: 5200,
					peakRms: 0.14,
				};
			}
			return {
				ok: true,
				recording: false,
				sampleId: req.sampleId,
				cancelled: true,
			};
		},
	};

	t.after(() => {
		globalThis.window.api.desktop.media = prevMedia;
		globalThis.window.api.computer = prevComputer;
		setLocale("en");
	});

	await setLocale("en");
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => {
			root.unmount();
		});
		client.clear();
		container.remove();
	});

	const settings = makeVoiceLockSettings({ mode: "voiceprint" });
	const renderCard = async () => {
		await act(async () => {
			root.render(
				createElement(
					QueryClientProvider,
					{ client },
					createElement(VoiceLockCard, {
						settings,
						hasRadientSession: true,
						onSettingsChanged: async () => {},
					}),
				),
			);
		});
		await flush();
	};

	// 1. Without "voice_sample" capability, Computer.app button stays hidden.
	await renderCard();
	assert.equal(
		container.querySelector("[data-voice-lock-add-computer-sample]"),
		null,
	);

	// 2. Live status update advertising "voice_sample" reveals the secondary button.
	computerStatus = {
		...computerStatus,
		capabilities: ["ax", "hud", "voice", "voice_sample"],
	};
	await act(async () => {
		statusListener?.(computerStatus);
	});
	await flush();

	const computerBtn = container.querySelector(
		"[data-voice-lock-add-computer-sample]",
	);
	assert.ok(
		computerBtn,
		"Computer.app mic sample button must render when voice_sample is advertised",
	);
	assert.match(computerBtn.textContent ?? "", RE_ADD_COMPUTER_SAMPLE);

	// 3. Click Start -> Stop uploads computer-app-sample.wav and invalidates profiles.
	await act(async () => {
		computerBtn.click();
	});
	await flush();
	assert.equal(sampleRequests[0].action, "start");
	assert.ok(
		container.querySelector("[data-voice-lock-cancel-computer-sample]"),
		"Cancel button must appear while recording",
	);

	await act(async () => {
		container.querySelector("[data-voice-lock-add-computer-sample]").click();
	});
	await flush();
	assert.equal(sampleRequests[1].action, "stop");
	assert.equal(sampleRequests[1].sampleId, "comp-sample-1");
	assert.equal(uploadedSamples.length, 1);
	assert.equal(uploadedSamples[0].op.profileId, "vp_calibrated");
	assert.equal(profileSampleCount, 3);

	// 4. Permission denied shows friendly macOS System Settings guidance.
	sampleMode = "permission_denied";
	await act(async () => {
		container.querySelector("[data-voice-lock-add-computer-sample]").click();
	});
	await flush();
	assert.match(container.textContent ?? "", RE_GRANT_MIC_PERMISSION);

	// 5. Unmounting while recording cancels active capture cleanly so macOS mic dot closes!
	sampleMode = "ok";
	await act(async () => {
		container.querySelector("[data-voice-lock-add-computer-sample]").click();
	});
	await flush();
	const cancelCountBefore = sampleRequests.filter(
		(r) => r.action === "cancel",
	).length;
	await act(async () => {
		root.unmount();
	});
	await flush();
	const cancelCountAfter = sampleRequests.filter(
		(r) => r.action === "cancel",
	).length;
	assert.equal(
		cancelCountAfter,
		cancelCountBefore + 1,
		"Unmounting VoiceLockCard mid-recording MUST cancel active Computer.app sample capture",
	);
});

test("R1/D1, D2, D4: startup Stop cancels late start with 0 uploads, context/disconnect cancels cleanly, competing actions disable, and narrow wrapping classes apply", async (t) => {
	const prevMedia = globalThis.window.api.desktop.media;
	const prevComputer = globalThis.window.api.computer;
	const prevSetInterval = globalThis.setInterval;
	const prevClearInterval = globalThis.clearInterval;
	const prevDateNow = Date.now;

	let fakeNow = 1_000_000;
	let nextTimerId = 1;
	const activeIntervals = new Map();
	Date.now = () => fakeNow;
	globalThis.setInterval = (fn, ms) => {
		const id = nextTimerId++;
		activeIntervals.set(id, { fn, ms });
		return id;
	};
	globalThis.clearInterval = (id) => {
		activeIntervals.delete(id);
	};

	const uploadedSamples = [];
	const sampleRequests = [];
	let currentProfiles = [makeProfile({ id: "vp_calibrated", vector_count: 2 })];
	const computerStatus = {
		available: true,
		running: true,
		stagedPath: "/Applications/Local Operator Computer.app",
		bundledPath: null,
		instanceId: "inst-r1",
		appVersion: "0.76.18",
		platform: "darwin",
		arch: "arm64",
		capabilities: ["ax", "hud", "voice", "voice_sample"],
		permissions: {
			accessibility: "granted",
			screen_recording: "granted",
			microphone: "granted",
			input: "granted",
		},
		listening: false,
		captureTier: 0,
		activeLeaseSessionId: null,
		shortcut: {
			enabled: false,
			value: "",
			display: "",
			status: "unavailable",
			deliveryVerified: false,
		},
	};
	let statusListener = null;
	let pendingStartResolve = null;
	let startSequence = 0;

	const sampleWavB64 = Buffer.from(
		"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00",
		"latin1",
	).toString("base64");

	globalThis.window.api.desktop.media = async (op, body) => {
		if (op.op === "voice_profile.list") {
			return {
				status: 200,
				kind: "json",
				body: { result: { profiles: currentProfiles } },
			};
		}
		if (op.op === "voice_profile.add_sample") {
			uploadedSamples.push({ op, body });
			return {
				status: 200,
				kind: "json",
				body: { result: { profile: makeProfile({ vector_count: 3 }) } },
			};
		}
		return { status: 200, kind: "json", body: { result: {} } };
	};

	globalThis.window.api.computer = {
		getStatus: async () => computerStatus,
		onStatusChanged: (cb) => {
			statusListener = cb;
			return () => {
				if (statusListener === cb) statusListener = null;
			};
		},
		voiceSample: (req) => {
			sampleRequests.push(req);
			if (req.action === "start") {
				startSequence += 1;
				if (startSequence === 1) {
					return new Promise((resolve) => {
						pendingStartResolve = resolve;
					});
				}
				return Promise.resolve({
					ok: true,
					recording: true,
					sampleId: `comp-sample-${startSequence}`,
				});
			}
			if (req.action === "stop") {
				return Promise.resolve({
					ok: true,
					recording: false,
					sampleId: req.sampleId,
					cancelled: false,
					audioB64: sampleWavB64,
					sampleRate: 16000,
					durationMs: 3200,
					peakRms: 0.14,
				});
			}
			return Promise.resolve({
				ok: true,
				recording: false,
				sampleId: req.sampleId,
				cancelled: true,
			});
		},
	};

	t.after(() => {
		globalThis.window.api.desktop.media = prevMedia;
		globalThis.window.api.computer = prevComputer;
		globalThis.setInterval = prevSetInterval;
		globalThis.clearInterval = prevClearInterval;
		Date.now = prevDateNow;
		setLocale("en");
	});

	await setLocale("en");
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => {
			root.unmount();
		});
		client.clear();
		container.remove();
	});

	const renderCard = async ({
		hasRadientSession = true,
		profileId = "default",
	} = {}) => {
		await act(async () => {
			root.render(
				createElement(
					QueryClientProvider,
					{ client },
					createElement(VoiceLockCard, {
						settings: makeVoiceLockSettings({
							mode: "voiceprint",
							profileId,
						}),
						hasRadientSession,
						onSettingsChanged: async () => {},
					}),
				),
			);
		});
		await flush();
	};

	await renderCard();

	// D4: Wrapping classes and icon shrink-0 across long localized labels (fr/es/ru).
	for (const locale of ["fr", "es", "ru"]) {
		await setLocale(locale);
		await renderCard();
		const btn = container.querySelector(
			"[data-voice-lock-add-computer-sample]",
		);
		assert.ok(btn, `${locale}: Computer.app sample button rendered`);
		for (const cls of [
			"max-w-full",
			"whitespace-normal",
			"h-auto",
			"min-h-7",
			"py-1",
			"text-start",
		]) {
			assert.ok(
				btn.className.includes(cls),
				`${locale}: button missing wrapping class ${cls} (got: ${btn.className})`,
			);
		}
		const icon = btn.querySelector("svg");
		assert.ok(icon, `${locale}: button icon present`);
		assert.ok(
			icon.getAttribute("class")?.includes("shrink-0"),
			`${locale}: icon must keep shrink-0`,
		);
	}
	await setLocale("en");
	await renderCard();

	// R1/D1: Delayed start + Stop clicked at 0ms before sampleId arrives -> late start
	// cancels immediately, never arms auto-stop timer, performs 0 uploads even past 10s!
	const startBtn = container.querySelector(
		"[data-voice-lock-add-computer-sample]",
	);
	await act(async () => {
		startBtn.click();
	});
	assert.ok(pendingStartResolve, "voiceSample(start) is pending");

	// Competing actions are disabled immediately while startup/recording is active (D2).
	for (const sel of [
		"[data-voice-lock-add-sample]",
		"[data-voice-lock-recalibrate]",
		"[data-voice-lock-test-mic]",
		"[data-voice-lock-delete]",
	]) {
		assert.equal(
			container.querySelector(sel)?.disabled,
			true,
			`D2: ${sel} must be disabled while Computer.app capture is active`,
		);
	}

	// Click Stop at 0ms while start is still pending.
	await act(async () => {
		container.querySelector("[data-voice-lock-add-computer-sample]").click();
	});
	await flush();
	assert.equal(
		container.querySelector("[data-voice-lock-computer-sample-status]"),
		null,
		"R1/D1: recording UI clears immediately on Stop during startup",
	);

	// Now late start resolves with a sampleId.
	await act(async () => {
		pendingStartResolve({
			ok: true,
			recording: true,
			sampleId: "comp-late-1",
		});
	});
	await flush();

	// Advance clock well past 10s and invoke any active computer-sample intervals (there should be none).
	fakeNow += 15_000;
	const computerIntervals = [...activeIntervals.values()].filter(
		(entry) => entry.ms === 100,
	);
	for (const { fn } of computerIntervals) {
		fn();
	}
	await flush();

	assert.ok(
		sampleRequests.some(
			(r) => r.action === "cancel" && r.sampleId === "comp-late-1",
		),
		"R1/D1: late start resolution MUST immediately cancel comp-late-1",
	);
	assert.equal(
		computerIntervals.length,
		0,
		"R1/D1: auto-stop timer MUST NOT be armed after cancelled startup",
	);
	assert.equal(
		sampleRequests.filter((r) => r.action === "stop").length,
		0,
		"R1/D1: stop must never fire for cancelled startup",
	);
	assert.equal(uploadedSamples.length, 0, "R1/D1: 0 uploads after early Stop");
	assert.equal(
		container.querySelector("[data-voice-lock-computer-sample-status]"),
		null,
		"R1/D1: UI stays idle",
	);

	// D2: Companion disconnect (running: false) mid-recording cancels capture cleanly
	// and never leaves an orphaned recording hint!
	await act(async () => {
		container.querySelector("[data-voice-lock-add-computer-sample]").click();
	});
	await flush();
	assert.ok(
		container.querySelector("[data-voice-lock-computer-sample-status]"),
		"recording status visible before disconnect",
	);
	await act(async () => {
		statusListener?.({ ...computerStatus, running: false });
	});
	await flush();
	assert.ok(
		sampleRequests.some(
			(r) => r.action === "cancel" && r.sampleId === "comp-sample-2",
		),
		"D2: companion running=false MUST cancel active capture",
	);
	assert.equal(
		container.querySelector("[data-voice-lock-computer-sample-status]"),
		null,
		"D2: recording hint MUST clear on companion disconnect (never orphaned)",
	);
	assert.equal(
		container.querySelector("[data-voice-lock-add-computer-sample]"),
		null,
		"D2: entry button hidden while companion is offline",
	);

	// Restore companion running -> start sample 3 -> sign-out cancels active capture (R1/D1).
	await act(async () => {
		statusListener?.({ ...computerStatus, running: true });
	});
	await flush();
	await act(async () => {
		container.querySelector("[data-voice-lock-add-computer-sample]").click();
	});
	await flush();
	await renderCard({ hasRadientSession: false });
	assert.ok(
		sampleRequests.some(
			(r) => r.action === "cancel" && r.sampleId === "comp-sample-3",
		),
		"R1/D1: sign-out MUST cancel active Computer.app sample capture",
	);

	// Restore sign-in with two profiles -> start sample 4 -> switch activeProfile.id cancels (R1/D1).
	currentProfiles = [
		makeProfile({ id: "vp_calibrated", vector_count: 2, is_default: true }),
		makeProfile({ id: "vp_second", vector_count: 1, is_default: false }),
	];
	await client.invalidateQueries({ queryKey: ["voice-lock", "profiles"] });
	await renderCard({ hasRadientSession: true, profileId: "vp_calibrated" });
	await act(async () => {
		container.querySelector("[data-voice-lock-add-computer-sample]").click();
	});
	await flush();
	await renderCard({ hasRadientSession: true, profileId: "vp_second" });
	assert.ok(
		sampleRequests.some(
			(r) => r.action === "cancel" && r.sampleId === "comp-sample-4",
		),
		"R1/D1: changing activeProfile.id MUST cancel active Computer.app sample capture",
	);
});

test("R2: requestDesktopMedia preserves all Voice Lock refusal codes as voiceCode on voice.utterance", async (t) => {
	const voiceLockCodes = [
		[422, "voice_lock_filtered"],
		[422, "voice_lock_insufficient_audio"],
		[422, "voice_profile_not_found"],
		[422, "voice_profile_recalibration_required"],
		[403, "personal_auth_required"],
		[403, "consent_required"],
		[409, "consent_version_stale"],
		[503, "isolation_unavailable"],
		[503, "isolation_unacknowledged"],
		[422, "speaker_isolation_unsupported_provider"],
		[422, "speaker_isolation_unsupported_model"],
	];
	let idx = 0;
	const server = http.createServer(async (req, res) => {
		for await (const _chunk of req) {
			// drain body
		}
		const [status, code] = voiceLockCodes[idx++];
		res.writeHead(status, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				detail: {
					code,
					message: `Refused with ${code}`,
				},
			}),
		);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const baseUrl = `http://127.0.0.1:${server.address().port}`;
	const wavBytes = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]);

	for (const [status, code] of voiceLockCodes) {
		const res = await requestDesktopMedia(
			{
				op: "voice.utterance",
				sessionId: "0123456789ab",
				requestId: "6f1c2a4e-1b2c-4d3e-8f90-123456789abc",
			},
			wavBytes,
			baseUrl,
			"synthetic-bearer",
		);
		assert.equal(res.kind, "error", code);
		assert.equal(res.status, status, code);
		assert.equal(
			res.voiceCode,
			code,
			`requestDesktopMedia MUST preserve voiceCode=${code}`,
		);
	}
});

test("Voice Lock pure audio helpers: createSpeechDetector, evaluateLocalClipQuality, and encodePcm16Wav", async () => {
	const makeConstantFrame = (amp, len = 640) => {
		const buf = new Float32Array(len);
		buf.fill(amp);
		return buf;
	};
	const makeClippedFrame = (len = 640) => {
		const buf = new Float32Array(len);
		buf.fill(0.2);
		buf[10] = 0.995;
		buf[11] = 0.996;
		buf[12] = 0.999;
		return buf;
	};

	// 1. Speech detector calibrates ambient floor (350ms), ignores transient clicks (<180ms),
	//    tolerates mid-phrase breath pauses (<1100ms), and auto-completes after >=2500ms voiced + >=1100ms silence.
	const detector = createSpeechDetector({ step: "normal" });
	let now = 0;
	const frameMs = 50;
	// 400ms ambient room tone (RMS = 0.005)
	for (let i = 0; i < 8; i += 1) {
		now += frameMs;
		const res = detector.pushFrame(makeConstantFrame(0.005), now, frameMs);
		assert.equal(res.state, "listening");
		assert.equal(res.action, "none");
	}
	// 100ms transient click (RMS = 0.08) -> rejected, remains listening!
	for (let i = 0; i < 2; i += 1) {
		now += frameMs;
		const res = detector.pushFrame(makeConstantFrame(0.08), now, frameMs);
		assert.equal(res.state, "listening");
	}
	now += frameMs;
	assert.equal(
		detector.pushFrame(makeConstantFrame(0.005), now, frameMs).state,
		"listening",
	);

	// Sustained normal speech: 1500ms -> 500ms breath pause -> 1300ms more speech = 2800ms voiced
	for (let i = 0; i < 30; i += 1) {
		now += frameMs;
		detector.pushFrame(makeConstantFrame(0.06), now, frameMs);
	}
	for (let i = 0; i < 10; i += 1) {
		now += frameMs;
		const pause = detector.pushFrame(makeConstantFrame(0.005), now, frameMs);
		assert.equal(pause.state, "speaking");
		assert.equal(pause.action, "none", "500ms breath pause never cuts speech");
	}
	for (let i = 0; i < 26; i += 1) {
		now += frameMs;
		detector.pushFrame(makeConstantFrame(0.06), now, frameMs);
	}
	// 1150ms trailing silence triggers auto_complete
	let finalAction = "none";
	for (let i = 0; i < 24; i += 1) {
		now += frameMs;
		const res = detector.pushFrame(makeConstantFrame(0.005), now, frameMs);
		if (res.action !== "none") {
			finalAction = res.action;
			break;
		}
	}
	assert.equal(finalAction, "auto_complete");
	const metrics = detector.getMetrics();
	assert.ok(metrics.voicedMs >= 2500);
	assert.equal(evaluateLocalClipQuality(metrics, "normal").ok, true);

	// 2. Early pause retry: <2000ms voiced + >=1400ms trailing silence -> early_short
	const shortDetector = createSpeechDetector({ step: "normal" });
	now = 0;
	for (let i = 0; i < 8; i += 1) {
		now += frameMs;
		shortDetector.pushFrame(makeConstantFrame(0.005), now, frameMs);
	}
	for (let i = 0; i < 20; i += 1) {
		now += frameMs;
		shortDetector.pushFrame(makeConstantFrame(0.06), now, frameMs); // 1000ms voiced
	}
	let shortAction = "none";
	for (let i = 0; i < 32; i += 1) {
		now += frameMs;
		const res = shortDetector.pushFrame(makeConstantFrame(0.005), now, frameMs);
		if (res.action !== "none") {
			shortAction = res.action;
			break;
		}
	}
	assert.equal(shortAction, "early_short");
	assert.equal(
		evaluateLocalClipQuality(shortDetector.getMetrics(), "normal").issue,
		"too_short",
	);

	// 3. Step 2 ("quiet") relaxed quality check prevents false positives on soft speech (0.006 RMS)
	const softMetrics = {
		voicedMs: 2600,
		medianVoicedRms: 0.006,
		p75VoicedRms: 0.0095,
		noiseFloor: 0.004,
		clippedFrameRatio: 0,
	};
	assert.equal(
		evaluateLocalClipQuality(softMetrics, "normal").issue,
		"too_quiet",
		"normal step flags 0.006 median RMS as too_quiet",
	);
	assert.equal(
		evaluateLocalClipQuality(softMetrics, "quiet").ok,
		true,
		"Step 2 quiet step accepts soft 0.006 median RMS without false positive",
	);
	assert.equal(
		evaluateLocalClipQuality(
			{ ...softMetrics, medianVoicedRms: 0.003 },
			"quiet",
		).issue,
		"too_quiet",
	);
	assert.equal(
		evaluateLocalClipQuality(
			{ ...softMetrics, medianVoicedRms: 0.05, clippedFrameRatio: 0.02 },
			"normal",
		).issue,
		"clipped",
	);
	assert.equal(
		evaluateLocalClipQuality(
			{
				voicedMs: 2600,
				medianVoicedRms: 0.02,
				p75VoicedRms: 0.022,
				noiseFloor: 0.015, // ~3.3 dB SNR (< 6 dB)
				clippedFrameRatio: 0,
			},
			"normal",
		).issue,
		"noisy",
	);

	// Clipping detector counts sustained >=3 consecutive samples at >=0.992
	const clipDetector = createSpeechDetector({ step: "normal" });
	now = 0;
	for (let i = 0; i < 8; i += 1) {
		now += frameMs;
		clipDetector.pushFrame(makeConstantFrame(0.005), now, frameMs);
	}
	for (let i = 0; i < 50; i += 1) {
		now += frameMs;
		clipDetector.pushFrame(makeClippedFrame(), now, frameMs);
	}
	assert.equal(
		evaluateLocalClipQuality(clipDetector.getMetrics(), "normal").issue,
		"clipped",
	);

	// 4. encodePcm16Wav builds valid 44-byte RIFF/WAVE PCM16 mono blob + resampleMonoPcm downsamples cleanly
	const pcm48k = new Float32Array(4800);
	for (let i = 0; i < pcm48k.length; i += 1) {
		pcm48k[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.5;
	}
	const pcm16k = resampleMonoPcm(pcm48k, 48_000, 16_000);
	assert.equal(pcm16k.length, 1600);
	const wavBlob = encodePcm16Wav(pcm16k, 16_000);
	assert.equal(wavBlob.type, "audio/wav");
	const bytes = new Uint8Array(await wavBlob.arrayBuffer());
	assert.equal(bytes.byteLength, 44 + 1600 * 2);
	const view = new DataView(bytes.buffer);
	assert.equal(String.fromCharCode(...bytes.slice(0, 4)), "RIFF");
	assert.equal(String.fromCharCode(...bytes.slice(8, 12)), "WAVE");
	assert.equal(String.fromCharCode(...bytes.slice(12, 16)), "fmt ");
	assert.equal(view.getUint16(20, true), 1, "PCM format = 1");
	assert.equal(view.getUint16(22, true), 1, "mono channel = 1");
	assert.equal(view.getUint32(24, true), 16_000, "sampleRate = 16000");
	assert.equal(view.getUint16(34, true), 16, "bitsPerSample = 16");
	assert.equal(String.fromCharCode(...bytes.slice(36, 40)), "data");
	assert.equal(view.getUint32(40, true), 1600 * 2);

	// 5. MAJOR 1 regression: immediate-onset speech (t = 0ms and t = 100ms) across
	//    normal conversational volumes (0.04, 0.05, 0.06, 0.08 RMS) never poisons
	//    `noiseFloor`, enters `"speaking"`, accumulates `voicedMs`, and auto-completes.
	for (const startDelayFrames of [0, 2]) {
		for (const speechRms of [0.04, 0.05, 0.06, 0.08]) {
			const early = createSpeechDetector({ step: "normal" });
			let t = 0;
			for (let i = 0; i < startDelayFrames; i += 1) {
				t += frameMs;
				const pre = early.pushFrame(makeConstantFrame(0.005), t, frameMs);
				assert.equal(pre.state, "listening");
			}
			let enteredSpeaking = false;
			for (let i = 0; i < 56; i += 1) {
				t += frameMs;
				const res = early.pushFrame(makeConstantFrame(speechRms), t, frameMs);
				if (res.state === "speaking") enteredSpeaking = true;
			}
			assert.equal(
				enteredSpeaking,
				true,
				`early speech (delay=${startDelayFrames * frameMs}ms, rms=${speechRms}) MUST enter speaking`,
			);
			let action = "none";
			for (let i = 0; i < 26; i += 1) {
				t += frameMs;
				const res = early.pushFrame(makeConstantFrame(0.005), t, frameMs);
				if (res.action !== "none") {
					action = res.action;
					break;
				}
			}
			assert.equal(
				action,
				"auto_complete",
				`early speech (delay=${startDelayFrames * frameMs}ms, rms=${speechRms}) MUST auto-complete`,
			);
			const m = early.getMetrics();
			assert.ok(
				m.voicedMs >= 2500,
				`voicedMs=${m.voicedMs} >= 2500 for early speech rms=${speechRms}`,
			);
			assert.equal(
				evaluateLocalClipQuality(m, "normal").ok,
				true,
				`early speech rms=${speechRms} MUST pass local quality check`,
			);
		}
	}

	// Transient 100ms desk bump during opening 350ms calibration never false-triggers
	// speaking and never poisons `noiseFloor`.
	const bumpDetector = createSpeechDetector({ step: "normal" });
	now = 0;
	for (const amp of [0.005, 0.08, 0.08, 0.005, 0.005, 0.005, 0.005, 0.005]) {
		now += frameMs;
		const res = bumpDetector.pushFrame(makeConstantFrame(amp), now, frameMs);
		assert.equal(res.state, "listening");
	}
	assert.ok(bumpDetector.getMetrics().noiseFloor <= 0.006);

	// 6. MAJOR 2 regression: Step 2 ("quiet") accepts soft speech (0.006, 0.008,
	//    0.010 RMS) over 0.0025 room noise, rejects pure 0.0025-0.003 room noise,
	//    and fires live `lowSignal` ("Speak a little louder") in [holdFloor, liveLowSignalFloor).
	for (const quietRms of [0.006, 0.008, 0.01]) {
		const qd = createSpeechDetector({ step: "quiet" });
		let t = 0;
		for (let i = 0; i < 8; i += 1) {
			t += frameMs;
			assert.equal(
				qd.pushFrame(makeConstantFrame(0.0025), t, frameMs).state,
				"listening",
			);
		}
		let spoke = false;
		for (let i = 0; i < 56; i += 1) {
			t += frameMs;
			const res = qd.pushFrame(makeConstantFrame(quietRms), t, frameMs);
			if (res.state === "speaking") spoke = true;
			assert.equal(
				res.lowSignal,
				false,
				`quiet speech rms=${quietRms} should not trigger lowSignal`,
			);
		}
		assert.equal(
			spoke,
			true,
			`Step 2 quiet rms=${quietRms} MUST enter speaking`,
		);
		let qAction = "none";
		for (let i = 0; i < 26; i += 1) {
			t += frameMs;
			const res = qd.pushFrame(makeConstantFrame(0.0025), t, frameMs);
			if (res.action !== "none") {
				qAction = res.action;
				break;
			}
		}
		assert.equal(qAction, "auto_complete");
		const qm = qd.getMetrics();
		assert.ok(qm.voicedMs >= 2500);
		assert.equal(
			evaluateLocalClipQuality(qm, "quiet").ok,
			true,
			`Step 2 quiet rms=${quietRms} MUST pass evaluateLocalClipQuality`,
		);
	}

	// Pure 0.0025–0.003 room noise never triggers speech on quiet OR normal steps.
	for (const step of ["quiet", "normal"]) {
		for (const noiseRms of [0.0025, 0.003]) {
			const idle = createSpeechDetector({ step });
			let t = 0;
			for (let i = 0; i < 40; i += 1) {
				t += frameMs;
				const res = idle.pushFrame(makeConstantFrame(noiseRms), t, frameMs);
				assert.equal(
					res.state,
					"listening",
					`${step} step must stay listening on ${noiseRms} room noise`,
				);
			}
		}
	}

	// Step 2 live lowSignal cue fires in [holdFloor=0.0035, liveLowSignalFloor=0.0045).
	const quietLowCue = createSpeechDetector({ step: "quiet" });
	now = 0;
	for (let i = 0; i < 8; i += 1) {
		now += frameMs;
		quietLowCue.pushFrame(makeConstantFrame(0.0025), now, frameMs);
	}
	for (let i = 0; i < 6; i += 1) {
		now += frameMs;
		quietLowCue.pushFrame(makeConstantFrame(0.008), now, frameMs);
	}
	let sawQuietLowSignal = false;
	for (let i = 0; i < 12; i += 1) {
		now += frameMs;
		const res = quietLowCue.pushFrame(makeConstantFrame(0.004), now, frameMs);
		assert.equal(res.state, "speaking");
		if (res.lowSignal) sawQuietLowSignal = true;
	}
	assert.equal(
		sawQuietLowSignal,
		true,
		"Step 2 quiet step MUST fire lowSignal cue in [0.0035, 0.0045)",
	);

	// Normal step live lowSignal cue fires in [holdFloor=0.011, liveLowSignalFloor=0.013).
	const normalLowCue = createSpeechDetector({ step: "normal" });
	now = 0;
	for (let i = 0; i < 8; i += 1) {
		now += frameMs;
		normalLowCue.pushFrame(makeConstantFrame(0.004), now, frameMs);
	}
	for (let i = 0; i < 6; i += 1) {
		now += frameMs;
		normalLowCue.pushFrame(makeConstantFrame(0.05), now, frameMs);
	}
	let sawNormalLowSignal = false;
	for (let i = 0; i < 12; i += 1) {
		now += frameMs;
		const res = normalLowCue.pushFrame(makeConstantFrame(0.012), now, frameMs);
		assert.equal(res.state, "speaking");
		if (res.lowSignal) sawNormalLowSignal = true;
	}
	assert.equal(
		sawNormalLowSignal,
		true,
		"Normal step MUST fire lowSignal cue in [0.011, 0.013)",
	);
});

test("startGuidedVoiceCapture Path A WebAudio PCM->WAV capture, silence trim, AbortSignal cleanup, and Path B teardown", async (t) => {
	const prevMediaDevices = globalThis.navigator?.mediaDevices;
	const prevAudioContext = globalThis.AudioContext;
	const prevRecorder = globalThis.MediaRecorder;
	t.after(() => {
		Object.defineProperty(globalThis.navigator, "mediaDevices", {
			configurable: true,
			value: prevMediaDevices,
		});
		globalThis.AudioContext = prevAudioContext;
		globalThis.MediaRecorder = prevRecorder;
	});

	let tracksStopped = 0;
	let contextsClosed = 0;
	let lastProcessor = null;
	let throwOnSource = false;

	Object.defineProperty(globalThis.navigator, "mediaDevices", {
		configurable: true,
		value: {
			getUserMedia: async () => ({
				getTracks: () => [
					{
						stop() {
							tracksStopped += 1;
						},
					},
				],
			}),
		},
	});

	globalThis.AudioContext = class FakePathAAudioContext {
		constructor() {
			this.sampleRate = 48_000;
			this.state = "suspended";
			this.destination = {};
		}
		async resume() {
			this.state = "running";
		}
		async close() {
			if (this.state !== "closed") {
				this.state = "closed";
				contextsClosed += 1;
			}
		}
		createMediaStreamSource() {
			if (throwOnSource) {
				throw new Error("Audio source graph failed");
			}
			return { connect() {}, disconnect() {} };
		}
		createAnalyser() {
			return { fftSize: 1024, smoothingTimeConstant: 0.6 };
		}
		createScriptProcessor() {
			const proc = {
				onaudioprocess: null,
				connect() {},
				disconnect() {},
			};
			lastProcessor = proc;
			return proc;
		}
		createGain() {
			return { gain: { value: 1 }, connect() {}, disconnect() {} };
		}
	};

	const emitFrames = (proc, count, amplitude) => {
		const samples = new Float32Array(2048); // ~42.67 ms @ 48 kHz
		for (let i = 0; i < samples.length; i += 1) {
			samples[i] =
				amplitude * Math.sin((2 * Math.PI * 440 * i) / 48_000) * Math.SQRT2;
		}
		const event = {
			inputBuffer: {
				getChannelData: () => samples,
			},
		};
		for (let n = 0; n < count; n += 1) {
			proc.onaudioprocess?.(event);
		}
	};

	// 1. Path A full capture: 3s leading silence -> 2.9s speech -> 1.2s trailing silence
	const states = [];
	const progressLog = [];
	let captured = null;
	await startGuidedVoiceCapture({
		step: "normal",
		fileBaseName: "voice-lock-normal",
		idleNudgeMs: 0,
		onStateChange: (s) => states.push(s),
		onProgress: (p) => progressLog.push(p),
		onCaptured: (clip, quality) => {
			captured = { clip, quality };
		},
	});
	assert.ok(lastProcessor?.onaudioprocess, "Path A wired ScriptProcessorNode");
	emitFrames(lastProcessor, 72, 0.003); // ~3.07s dead leading silence
	emitFrames(lastProcessor, 68, 0.06); // ~2.90s voiced speech
	emitFrames(lastProcessor, 30, 0.003); // ~1.28s trailing silence -> auto-complete

	assert.deepEqual(states, ["listening", "speaking"]);
	assert.ok(progressLog.some((p) => p.elapsedMs > 2000 && p.voicedMs >= 2500));
	assert.ok(captured, "Path A auto-completed and emitted captured clip");
	assert.equal(captured.quality.ok, true);
	assert.equal(captured.clip.file.name, "voice-lock-normal.wav");
	assert.equal(captured.clip.file.type, "audio/wav");
	// Silence trim dropped the ~3s leading dead silence: trimmed clip stays near speech + pre/post padding.
	assert.ok(
		captured.clip.durationMs >= 2500 && captured.clip.durationMs < 4600,
		`trimmed WAV duration=${captured.clip.durationMs}ms excludes dead leading silence`,
	);
	const wavBytes = new Uint8Array(await captured.clip.file.arrayBuffer());
	const wavView = new DataView(wavBytes.buffer);
	assert.equal(String.fromCharCode(...wavBytes.slice(0, 4)), "RIFF");
	assert.equal(String.fromCharCode(...wavBytes.slice(8, 12)), "WAVE");
	assert.equal(wavView.getUint16(20, true), 1, "PCM format");
	assert.equal(wavView.getUint16(22, true), 1, "mono");
	assert.equal(wavView.getUint32(24, true), 16_000, "16 kHz");
	assert.equal(wavView.getUint16(34, true), 16, "16-bit");
	assert.equal(
		tracksStopped,
		1,
		"Path A stopped microphone track on auto-complete",
	);
	assert.equal(
		contextsClosed,
		1,
		"Path A closed AudioContext on auto-complete",
	);
	assert.equal(lastProcessor.onaudioprocess, null, "onaudioprocess detached");

	// 2. Path A AbortSignal tears down track, processor, and AudioContext without calling onCaptured
	const abortController = new AbortController();
	let abortedCaptureCount = 0;
	await startGuidedVoiceCapture({
		step: "normal",
		fileBaseName: "voice-lock-aborted",
		signal: abortController.signal,
		idleNudgeMs: 0,
		onCaptured: () => {
			abortedCaptureCount += 1;
		},
	});
	const abortedProc = lastProcessor;
	emitFrames(abortedProc, 10, 0.003);
	abortController.abort();
	assert.equal(tracksStopped, 2, "AbortSignal stopped microphone track");
	assert.equal(contextsClosed, 2, "AbortSignal closed AudioContext");
	assert.equal(abortedProc.onaudioprocess, null);
	assert.equal(abortedCaptureCount, 0);

	// 3. MINOR 4 + MINOR 3: setup throw closes leaked AudioContext immediately and
	//    falls back to Path B; Path B finishNow() when recorder is inactive runs
	//    teardown and settles via onError rather than leaking or hanging.
	throwOnSource = true;
	let inactiveRecorder = null;
	globalThis.MediaRecorder = class FakeInactiveFallbackRecorder {
		static isTypeSupported() {
			return true;
		}
		constructor() {
			this.state = "inactive";
			this.mimeType = "audio/webm";
			inactiveRecorder = this;
		}
		start() {
			this.state = "recording";
		}
		stop() {
			this.state = "inactive";
		}
	};
	let fallbackError = null;
	const fallbackHandle = await startGuidedVoiceCapture({
		step: "normal",
		fileBaseName: "voice-lock-fallback",
		idleNudgeMs: 0,
		onError: (err) => {
			fallbackError = err;
		},
	});
	assert.equal(
		contextsClosed,
		3,
		"MINOR 4: throwing in createMediaStreamSource still closed freshly constructed AudioContext",
	);
	// Force recorder inactive before finishNow() to test MINOR 3 teardown & error settlement.
	inactiveRecorder.state = "inactive";
	await fallbackHandle.finishNow();
	assert.equal(tracksStopped, 3, "MINOR 3: inactive finishNow stopped tracks");
	assert.ok(
		fallbackError instanceof Error,
		"MINOR 3: inactive finishNow settled cleanly via onError",
	);
});

test("VoiceLock walkthrough: sample_index jump-back preserves other clip, add-sample skips consent, and auto-selects Radient speech provider + ElevenLabs mismatch note", async (t) => {
	const mic = installFakeMic();
	const prevReq = globalThis.window.api.desktop.request;
	const prevMedia = globalThis.window.api.desktop.media;
	t.after(() => {
		mic.restore();
		globalThis.window.api.desktop.request = prevReq;
		globalThis.window.api.desktop.media = prevMedia;
	});

	// Verify resolveEnrollmentErrorCode handles new codes + VoiceProfileRequestError sampleIndex
	assert.equal(
		resolveEnrollmentErrorCode(
			new VoiceProfileRequestError(
				422,
				"too long",
				undefined,
				"enrollment_too_long",
				1,
			),
		),
		"enrollment_too_long",
	);
	assert.equal(
		resolveEnrollmentErrorCode(
			new VoiceProfileRequestError(
				422,
				"invalid",
				undefined,
				"enrollment_audio_invalid",
			),
		),
		"enrollment_audio_invalid",
	);

	// 1. sample_index=0 rejection jumps directly to step1, preserves step2 clip, and auto-submits once step1 passes!
	const edits = [];
	let currentProvider = null;
	let profiles = [];
	let createAttempt = 0;
	let currentSettings = makeVoiceLockSettings({ mode: "off" });

	globalThis.window.api.desktop.request = async (req) => {
		if (req.op === "capabilities") {
			return {
				status: 200,
				body: {
					status: 200,
					result: {
						desktop_contract: 1,
						desktop_available: true,
						desktop_auth: "bearer",
						features: { settings: 1, auth: 1, voice: 2, tts: 1, radient: 1 },
					},
				},
			};
		}
		if (req.op === "voice.status") {
			return {
				status: 200,
				body: {
					status: 200,
					result: {
						active: null,
						provider: currentProvider,
						providers: {
							radient: { ready: true, reason: null },
							elevenlabs: { ready: true, reason: null },
						},
					},
				},
			};
		}
		if (req.op === "settings.edit") {
			edits.push({ key: req.key, value: req.value });
			if (req.key === "speech.provider") {
				currentProvider = req.value;
			}
			currentSettings = currentSettings.map((row) =>
				row.key === req.key ? { ...row, value: req.value } : row,
			);
			return { status: 200, body: { status: 200, result: {} } };
		}
		return { status: 200, body: { status: 200, result: {} } };
	};

	let consentRequests = 0;
	let addSampleCalls = 0;
	globalThis.window.api.desktop.media = async (op) => {
		if (op.op === "voice_profile.list") {
			return { status: 200, kind: "json", body: { result: { profiles } } };
		}
		if (op.op === "voice_profile.consent") {
			consentRequests += 1;
			return { status: 200, kind: "json", body: { result: FULL_CONSENT } };
		}
		if (op.op === "voice_profile.create") {
			createAttempt += 1;
			if (createAttempt === 1) {
				return {
					status: 422,
					kind: "error",
					detail: "Clip 0 clipped",
					refusal: {
						code: "enrollment_clipped",
						params: { sample_index: 0 },
					},
				};
			}
			const created = makeProfile({ id: "vp_auto_1" });
			profiles = [created];
			return { status: 200, kind: "json", body: { result: created } };
		}
		if (op.op === "voice_profile.add_sample") {
			addSampleCalls += 1;
			const updated = makeProfile({ id: "vp_auto_1", vector_count: 3 });
			profiles = [updated];
			return { status: 200, kind: "json", body: { result: updated } };
		}
		return { status: 200, kind: "json", body: { result: {} } };
	};

	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => {
			root.unmount();
		});
		client.clear();
		container.remove();
	});

	const renderCard = async () => {
		await act(async () => {
			root.render(
				createElement(
					QueryClientProvider,
					{ client },
					createElement(VoiceLockCard, {
						settings: currentSettings,
						hasRadientSession: true,
						onSettingsChanged: async () => {},
						modalStepAdvanceDelayMs: 0,
						modalRetryRearmDelayMs: 0,
					}),
				),
			);
		});
		await flush();
	};
	await renderCard();

	// Clicking "Set up Voice Lock" starts walkthrough
	await act(async () => {
		container.querySelector("[data-voice-lock-calibrate]").click();
	});
	await flush();
	await act(async () => {
		document.body.querySelector("[data-voice-lock-consent-checkbox]").click();
	});
	await flush();
	await act(async () => {
		document.body.querySelector("[data-voice-lock-consent-continue]").click();
	});
	await flush();

	// Finish Step 1 -> Step 2 -> server returns enrollment_clipped with sample_index: 0
	await act(async () => {
		document.body.querySelector("[data-voice-lock-done-speaking]").click();
	});
	await flush(6);
	await act(async () => {
		document.body.querySelector("[data-voice-lock-done-speaking]").click();
	});
	await flush(6);

	const modalEl = document.body.querySelector(
		"[data-voice-lock-calibration-modal]",
	);
	assert.equal(
		modalEl?.getAttribute("data-voice-lock-step"),
		"step1",
		"sample_index=0 jumps back to step1",
	);
	assert.ok(
		modalEl?.textContent.includes("Your other recording is still saved."),
		"reassures user that Step 2 recording is preserved",
	);
	assert.ok(
		document.body.querySelector('[data-voice-lock-error="enrollment_clipped"]'),
	);

	// Re-speak ONLY Step 1 -> auto-submits immediately with preserved Step 2 clip -> Done!
	await act(async () => {
		document.body.querySelector("[data-voice-lock-done-speaking]").click();
	});
	await flush(8);
	await renderCard();

	assert.equal(
		document.body
			.querySelector("[data-voice-lock-calibration-modal]")
			?.getAttribute("data-voice-lock-step"),
		"done",
	);
	// Auto-selected Radient speech provider when provider was null and radient was ready!
	assert.ok(
		edits.some((e) => e.key === "speech.provider" && e.value === "radient"),
		"Auto-selects speech.provider = radient when unset and ready",
	);
	assert.ok(
		document.body.querySelector("[data-voice-lock-radient-selected]"),
		"Done view confirms Radient speech was also selected",
	);
	await act(async () => {
		document.body.querySelector("[data-voice-lock-done]").click();
	});
	await flush();

	// 2. Add mic sample skips consent directly to stage="sample" and does NOT force mode when mode is "off"
	currentSettings = makeVoiceLockSettings({
		mode: "off",
		profileId: "vp_auto_1",
	});
	await renderCard();
	const consentBefore = consentRequests;
	const editsBefore = edits.length;
	await act(async () => {
		container.querySelector("[data-voice-lock-add-sample]").click();
	});
	await flush();
	assert.equal(
		consentRequests,
		consentBefore,
		"Add mic sample skips consent fetch",
	);
	assert.equal(
		document.body
			.querySelector("[data-voice-lock-calibration-modal]")
			?.getAttribute("data-voice-lock-step"),
		"sample",
	);
	await act(async () => {
		document.body.querySelector("[data-voice-lock-done-speaking]").click();
	});
	await flush(8);
	assert.equal(addSampleCalls, 1);
	assert.equal(
		edits.slice(editsBefore).some((e) => e.key === "stt.voice_lock.mode"),
		false,
		"Add mic sample must NOT override stt.voice_lock.mode when user had mode off",
	);
	await act(async () => {
		document.body.querySelector("[data-voice-lock-done]").click();
	});
	await flush();

	// 3. ElevenLabs mismatch alert renders when provider=elevenlabs & mode=voiceprint + 1-click Switch to Radient
	currentProvider = "elevenlabs";
	currentSettings = makeVoiceLockSettings({
		mode: "voiceprint",
		profileId: "vp_auto_1",
	});
	await client.invalidateQueries({ queryKey: ["desktop", "voice"] });
	await renderCard();
	const mismatchAlert = container.querySelector(
		"[data-voice-lock-provider-note]",
	);
	assert.ok(mismatchAlert, "ElevenLabs mismatch info alert rendered");
	const switchBtn = container.querySelector("[data-voice-lock-switch-radient]");
	assert.ok(switchBtn, "1-click Switch to Radient button rendered");
	await act(async () => {
		switchBtn.click();
	});
	await flush();
	assert.equal(currentProvider, "radient");

	// 4. Multi-device hint and 8-sample default cap (honoring consent.max_samples_per_profile when returned)
	const hintEl = container.querySelector("[data-voice-lock-multi-device-hint]");
	assert.ok(hintEl, "multi-device sample hint rendered on calibrated profile");
	assert.ok(
		hintEl.textContent.includes("mobile device") &&
			hintEl.textContent.includes("4"),
		"multi-device hint reflects server-reported consent.max_samples_per_profile",
	);
	// Fresh card without prior consent fetch defaults to 8-sample cap (enabled at 4, disabled at 8)
	const freshClient = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const freshContainer = document.createElement("div");
	document.body.appendChild(freshContainer);
	const freshRoot = createRoot(freshContainer);
	t.after(async () => {
		await act(async () => {
			freshRoot.unmount();
		});
		freshClient.clear();
		freshContainer.remove();
	});
	profiles = [makeProfile({ id: "vp_multi", vector_count: 4 })];
	await act(async () => {
		freshRoot.render(
			createElement(
				QueryClientProvider,
				{ client: freshClient },
				createElement(VoiceLockCard, {
					settings: makeVoiceLockSettings({
						mode: "voiceprint",
						profileId: "vp_multi",
					}),
					hasRadientSession: true,
					onSettingsChanged: async () => {},
				}),
			),
		);
	});
	await flush();
	assert.equal(
		freshContainer.querySelector("[data-voice-lock-add-sample]")?.disabled,
		false,
		"Add mic sample stays enabled at 4 samples under the 8-sample default cap",
	);
	assert.ok(
		freshContainer
			.querySelector("[data-voice-lock-multi-device-hint]")
			?.textContent.includes("8"),
		"multi-device hint defaults to 8 total samples before consent override",
	);
	profiles = [makeProfile({ id: "vp_multi", vector_count: 8 })];
	await freshClient.invalidateQueries({ queryKey: ["voice-lock", "profiles"] });
	await flush();
	assert.equal(
		freshContainer.querySelector("[data-voice-lock-add-sample]")?.disabled,
		true,
		"Add mic sample disables at 8 samples",
	);
});

test("Wave 1 regressions: stale-consent clears immediately, closed-modal session guard ignores late resolve, Pause mic shows status during coaching, and registryDisabled renders one message", async (t) => {
	const mic = installFakeMic();
	const prevReq = globalThis.window.api.desktop.request;
	const prevMedia = globalThis.window.api.desktop.media;
	t.after(() => {
		mic.restore();
		globalThis.window.api.desktop.request = prevReq;
		globalThis.window.api.desktop.media = prevMedia;
	});

	// 1. D4: registryDisabled renders compatibility message ONCE and Card uses padding="none"
	const cardClient = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const cardContainer = document.createElement("div");
	document.body.appendChild(cardContainer);
	const cardRoot = createRoot(cardContainer);
	t.after(async () => {
		await act(async () => {
			cardRoot.unmount();
		});
		cardClient.clear();
		cardContainer.remove();
	});
	await act(async () => {
		cardRoot.render(
			createElement(
				QueryClientProvider,
				{ client: cardClient },
				createElement(VoiceLockCard, {
					settings: [],
					hasRadientSession: true,
					onSettingsChanged: async () => {},
				}),
			),
		);
	});
	await flush();
	const compatMatches = (
		cardContainer.textContent.match(RE_BACKEND_COMPAT) ?? []
	).length;
	assert.equal(
		compatMatches,
		1,
		"D4: backend compatibility message MUST render exactly once when registryDisabled",
	);
	const cardEl = cardContainer.querySelector("[data-voice-lock-card]");
	assert.ok(
		!cardEl.className.split(RE_WHITESPACE).includes("p-4"),
		"D4: outer <Card> omits redundant p-4 so padding is 16px, not 32px",
	);

	// 2. MINOR 2 + D2: stale consent clears old terms while reload is pending,
	//    late submit after close never fires onSuccess, and Pause mic displays
	//    "Microphone paused" even while retryCoaching is visible.
	let consentCall = 0;
	let resolveSecondConsent = null;
	let resolveLateCreate = null;
	let createCall = 0;
	globalThis.window.api.desktop.media = async (op) => {
		if (op.op === "voice_profile.consent") {
			consentCall += 1;
			if (consentCall === 1) {
				return {
					status: 200,
					kind: "json",
					body: {
						result: { ...FULL_CONSENT, consent_version: "2026-12-16.v1" },
					},
				};
			}
			return await new Promise((resolve) => {
				resolveSecondConsent = () =>
					resolve({
						status: 200,
						kind: "json",
						body: {
							result: { ...FULL_CONSENT, consent_version: "2026-12-16.v2" },
						},
					});
			});
		}
		if (op.op === "voice_profile.create") {
			createCall += 1;
			if (createCall === 1) {
				return {
					status: 409,
					kind: "error",
					detail: "Consent version stale",
					refusal: { code: "consent_version_stale" },
				};
			}
			if (createCall === 2) {
				return {
					status: 422,
					kind: "error",
					detail: "Low SNR",
					refusal: { code: "enrollment_low_snr" },
				};
			}
			return await new Promise((resolve) => {
				resolveLateCreate = () =>
					resolve({
						status: 200,
						kind: "json",
						body: { result: makeProfile({ id: "vp_late_closed" }) },
					});
			});
		}
		return { status: 200, kind: "json", body: { result: {} } };
	};

	const modalContainer = document.createElement("div");
	document.body.appendChild(modalContainer);
	const modalRoot = createRoot(modalContainer);
	t.after(async () => {
		await act(async () => {
			modalRoot.unmount();
		});
		modalContainer.remove();
	});

	let onSuccessCalls = 0;
	const renderModal = async (isOpen) => {
		await act(async () => {
			modalRoot.render(
				createElement(VoiceLockCalibrationModal, {
					open: isOpen,
					mode: "enroll",
					defaultSensitivity: "standard",
					stepAdvanceDelayMs: 0,
					retryRearmDelayMs: 0,
					onOpenChange: () => {},
					onSuccess: () => {
						onSuccessCalls += 1;
					},
				}),
			);
		});
		await flush();
	};

	await renderModal(true);
	await act(async () => {
		document.body.querySelector("[data-voice-lock-consent-checkbox]").click();
	});
	await flush();
	await act(async () => {
		document.body.querySelector("[data-voice-lock-consent-continue]").click();
	});
	await flush();
	await act(async () => {
		document.body.querySelector("[data-voice-lock-done-speaking]").click();
	});
	await flush(6);
	await act(async () => {
		document.body.querySelector("[data-voice-lock-done-speaking]").click();
	});
	await flush(6);

	// While v2 consent fetch is still in flight, stale v1 terms MUST be cleared
	// and the continue button MUST remain disabled.
	assert.equal(
		document.body.querySelector("[data-voice-lock-consent-checkbox]"),
		null,
		"MINOR 2: stale consent checkbox cleared while fresh terms load",
	);
	assert.equal(
		document.body.querySelector("[data-voice-lock-consent-continue]").disabled,
		true,
	);
	resolveSecondConsent();
	await flush(4);
	assert.ok(
		document.body
			.querySelector("[data-voice-lock-consent]")
			.textContent.includes("2026-12-16.v2"),
	);

	// Submit with v2 -> triggers enrollment_low_snr retry coaching -> click Pause mic -> shows "Microphone paused"
	await act(async () => {
		document.body.querySelector("[data-voice-lock-consent-checkbox]").click();
	});
	await flush();
	await act(async () => {
		document.body.querySelector("[data-voice-lock-consent-continue]").click();
	});
	await flush(6);
	assert.ok(
		document.body.querySelector('[data-voice-lock-error="enrollment_low_snr"]'),
	);
	await act(async () => {
		document.body.querySelector("[data-voice-lock-pause-mic]").click();
	});
	await flush();
	const modalEl = document.body.querySelector(
		"[data-voice-lock-calibration-modal]",
	);
	assert.ok(
		modalEl.textContent.includes("Microphone paused"),
		"D2: Pause mic immediately surfaces 'Microphone paused' even while retryCoaching is shown",
	);

	// Resume -> complete Step 2 -> createCall=3 hangs in flight -> close modal -> resolve late -> onSuccess MUST NOT fire
	await act(async () => {
		document.body.querySelector("[data-voice-lock-pause-mic]").click();
	});
	await flush();
	await act(async () => {
		document.body.querySelector("[data-voice-lock-done-speaking]").click();
	});
	await flush(6);
	assert.ok(resolveLateCreate, "3rd createVoiceProfile request is in flight");
	await renderModal(false);
	resolveLateCreate();
	await flush(6);
	assert.equal(
		onSuccessCalls,
		0,
		"MINOR 2: late resolution after modal close MUST NOT call onSuccess",
	);
});

test("VoiceLockCard Test Mic prefers effective_threshold over threshold when returned", async (t) => {
	const prevMedia = globalThis.window.api.desktop.media;
	t.after(() => {
		globalThis.window.api.desktop.media = prevMedia;
	});
	globalThis.window.api.desktop.media = async (op) => {
		if (op.op === "voice_profile.list") {
			return {
				status: 200,
				kind: "json",
				body: { result: { profiles: [makeProfile()] } },
			};
		}
		return { status: 200, kind: "json", body: { result: {} } };
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => {
			root.unmount();
		});
		client.clear();
		container.remove();
	});
	await act(async () => {
		root.render(
			createElement(
				QueryClientProvider,
				{ client },
				createElement(VoiceLockCard, {
					settings: makeVoiceLockSettings({
						mode: "voiceprint",
						profileId: "vp_calibrated",
					}),
					hasRadientSession: true,
					onSettingsChanged: async () => {},
					initialTestResult: makeTestResponse({
						score: 0.88,
						threshold: 0.65,
						effective_threshold: 0.72,
					}),
				}),
			),
		);
	});
	await flush();

	const testResultEl = container.querySelector(
		'[data-voice-lock-test-result="matched"]',
	);
	assert.ok(testResultEl, "matched Test Mic result rendered");
	assert.ok(testResultEl.textContent.includes("0.72"));
	assert.equal(testResultEl.textContent.includes("0.65"), false);
	const marker = container.querySelector("[data-voice-lock-threshold-marker]");
	assert.ok(marker, "threshold marker rendered");
	assert.equal(marker.style.insetInlineStart, "72%");
});

test("Voice Lock files introduce zero client-side ML weights or runtimes", () => {
	const voiceLockFiles = [
		"src/renderer/src/shared/api/local-operator/speech-api.ts",
		"src/renderer/src/shared/api/local-operator/transcription-api.ts",
		"src/renderer/src/shared/lib/voice-lock-dictation.ts",
		"src/renderer/src/shared/lib/voice-lock-recorder.ts",
		"src/renderer/src/features/settings/components/voice-lock-card.tsx",
		"src/renderer/src/features/settings/components/voice-lock-calibration-modal.tsx",
		"src/renderer/src/features/settings/components/voice-lock-waveform.tsx",
	];
	for (const file of voiceLockFiles) {
		const source = readFileSync(file, "utf8");
		for (const forbidden of [
			"onnxruntime",
			"sherpa-onnx",
			".onnx",
			".ort",
			".tflite",
		]) {
			assert.equal(
				source.includes(forbidden),
				false,
				`${file} must never reference ${forbidden}`,
			);
		}
	}
});
