import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * Radient Voice Lock Stage A Desktop UI test suite (RFC §5.1–§5.4, §10.1–§10.2).
 *
 * Covers the real shipped modules end-to-end via esbuild + jsdom + loopback HTTP:
 *   1. Strict `parseSpeakerIsolation` and voice-profile parsers + #5334 attribution preservation.
 *   2. Main-process media relay (`requestDesktopMedia`) for all 7 voice-profile ops + refusal codes.
 *   3. Fail-closed dictation decision matrix (`no_target_speech`, `insufficient_audio`,
 *      `matched` + background words, `degraded_passthrough` pre-insertion warning vs fail-closed,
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
				voiceLockConfigFromSettings,
				voiceLockFailureMessage,
			} from "./src/renderer/src/shared/lib/voice-lock-dictation";
			export { VoiceLockCard } from "./src/renderer/src/features/settings/components/voice-lock-card";
			export { VoiceLockCalibrationModal } from "./src/renderer/src/features/settings/components/voice-lock-calibration-modal";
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
	evaluateTranscriptionVoiceLock,
	voiceLockConfigFromSettings,
	VoiceLockCard,
	VoiceLockCalibrationModal,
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

test("evaluateTranscriptionVoiceLock enforces fail-closed outcomes and attended degraded warning", () => {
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

	// degraded_passthrough under failMode="degraded_passthrough" on attended composer -> visible warning before insert
	const attendedWarn = evaluateTranscriptionVoiceLock(
		degradedPayload,
		{ ...voiceprintCfg, failMode: "degraded_passthrough" },
		"attended_composer",
	);
	assert.equal(attendedWarn.kind, "insert");
	assert.equal(attendedWarn.text, "unverified dictation");
	assert.equal(
		attendedWarn.degradedWarning,
		"Voice Lock unavailable — unfiltered dictation",
	);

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

	// RFC §10.2 desktop mic capture constraints
	assert.deepEqual(VOICE_LOCK_AUDIO_CONSTRAINTS, {
		echoCancellation: true,
		noiseSuppression: true,
		autoGainControl: true,
	});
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
			value: overrides.failMode ?? "closed",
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
					}),
				),
			);
		});
		await flush();
	};
	await renderCard();

	// Mode selector binds to stt.voice_lock.mode
	const firstSpeakerInput = container.querySelector(
		'[data-voice-lock-mode-option="first_speaker"] input[type="radio"]',
	);
	assert.ok(firstSpeakerInput);
	await act(async () => {
		firstSpeakerInput.click();
	});
	await flush();
	await renderCard();
	assert.deepEqual(edits[0], {
		key: "stt.voice_lock.mode",
		value: "first_speaker",
	});

	// Sensitivity binds to stt.voice_lock.sensitivity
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

	// Fail-mode toggle binds to stt.voice_lock.fail_mode
	const degradedInput = container.querySelector(
		'[data-voice-lock-fail-mode="degraded_passthrough"] input[type="radio"]',
	);
	assert.ok(degradedInput);
	await act(async () => {
		degradedInput.click();
	});
	await flush();
	await renderCard();
	assert.deepEqual(edits[2], {
		key: "stt.voice_lock.fail_mode",
		value: "degraded_passthrough",
	});

	// Open 2-step calibration modal -> fetches server consent and displays exact disclosure text
	const calibrateBtn = container.querySelector("[data-voice-lock-calibrate]");
	assert.ok(calibrateBtn);
	await act(async () => {
		calibrateBtn.click();
	});
	await flush();

	const disclosureEl = document.body.querySelector("[data-voice-lock-consent]");
	assert.ok(disclosureEl, "server disclosure box is rendered");
	assert.ok(
		disclosureEl.textContent.includes("SERVER_STORAGE_DISCLOSURE_EXACT"),
	);
	assert.ok(
		disclosureEl.textContent.includes("SERVER_SCRATCH_DISCLOSURE_EXACT"),
	);
	assert.ok(disclosureEl.textContent.includes("SERVER_VENDOR_RETENTION_EXACT"));

	// Step 1 record button is disabled before explicit consent opt-in
	const step1Btn = document.body.querySelector(
		"[data-voice-lock-record-step1]",
	);
	assert.equal(step1Btn.disabled, true);

	// Accept consent checkbox
	const checkbox = document.body.querySelector(
		"[data-voice-lock-consent-checkbox]",
	);
	assert.ok(checkbox);
	await act(async () => {
		checkbox.click();
	});
	await flush();
	assert.equal(step1Btn.disabled, false);

	// Record Step 1 (start -> stop): D5 requires BOTH Step 1 and Step 2 for enrollment!
	const step2Btn = document.body.querySelector(
		"[data-voice-lock-record-step2]",
	);
	// D9: Step 1 and Step 2 buttons carry distinct accessible names.
	assert.notEqual(
		step1Btn.getAttribute("aria-label"),
		step2Btn.getAttribute("aria-label"),
	);
	await act(async () => {
		step1Btn.click();
	});
	await flush();
	await act(async () => {
		step1Btn.click();
	});
	await flush();

	const submitBtn = document.body.querySelector("[data-voice-lock-submit]");
	assert.equal(
		submitBtn.disabled,
		true,
		"D5: Save stays disabled until Step 2 is also recorded",
	);

	// Record Step 2 (start -> stop)
	assert.equal(step2Btn.disabled, false);
	await act(async () => {
		step2Btn.click();
	});
	await flush();
	await act(async () => {
		step2Btn.click();
	});
	await flush();

	// First submit triggers enrollment_low_snr -> friendly retry alert shown
	assert.equal(submitBtn.disabled, false);
	await act(async () => {
		submitBtn.click();
	});
	await flush();

	const errBanner = document.body.querySelector(
		'[data-voice-lock-error="enrollment_low_snr"]',
	);
	assert.ok(errBanner, "friendly low-SNR retry message displayed");
	assert.match(errBanner.textContent, RE_LOW_SNR);

	// Second submit succeeds -> submits 2 clips + consent_accepted=true + consent_version
	await act(async () => {
		submitBtn.click();
	});
	await flush();

	const enrollOp = mediaOps.findLast((m) => m.op === "voice_profile.create");
	assert.equal(enrollOp.consentAccepted, true);
	assert.equal(enrollOp.consentVersion, "2026-12-15.v1");
	assert.equal(enrollOp.parts.length, 2);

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

	// Delete Profile (two-step confirmation: D8 named destructive action + safe Cancel focus + M4 profile_id reset)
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

	// VoiceLock config parser handles unknown values by falling back safely
	assert.deepEqual(voiceLockConfigFromSettings([]), {
		mode: "off",
		sensitivity: "standard",
		profileId: "default",
		failMode: "closed",
	});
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
		document.body.querySelector("[data-voice-lock-record-step1]").click();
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

test("M1/D4/D9/D1: consent_version_stale preserves alert banner, modal bounds height, and revoking consent cancels active take", async (t) => {
	const mic = installFakeMic();
	const prevMedia = globalThis.window.api.desktop.media;
	let consentCalls = 0;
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
			return {
				status: 409,
				kind: "error",
				detail: "Consent version stale",
				refusal: { code: "consent_version_stale" },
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
				onOpenChange: () => {},
				onSuccess: () => {},
			}),
		);
	});
	await flush();

	// D4: viewport-bounded scrollable dialog panel
	const dialogEl = document.body.querySelector(
		"[data-voice-lock-calibration-modal]",
	);
	assert.ok(dialogEl.className.includes("max-h-[calc(100vh-2rem)]"));
	assert.ok(dialogEl.className.includes("overflow-hidden"));

	const checkbox = document.body.querySelector(
		"[data-voice-lock-consent-checkbox]",
	);
	const step1Btn = document.body.querySelector(
		"[data-voice-lock-record-step1]",
	);
	const step2Btn = document.body.querySelector(
		"[data-voice-lock-record-step2]",
	);
	await act(async () => {
		checkbox.click();
	});
	await flush();

	// D1: unchecking consent mid-take cancels active recording immediately
	await act(async () => {
		step1Btn.click();
	});
	await flush();
	assert.equal(step1Btn.disabled, false, "Stop is never disabled while active");
	await act(async () => {
		checkbox.click();
	});
	await flush();
	assert.ok(
		step1Btn.textContent.includes("Start recording"),
		"consent withdrawal cancelled active recording",
	);

	// Re-consent, record both steps, submit -> 409 consent_version_stale
	await act(async () => {
		checkbox.click();
	});
	await flush();
	for (const btn of [step1Btn, step2Btn]) {
		await act(async () => {
			btn.click();
		});
		await flush();
		await act(async () => {
			btn.click();
		});
		await flush();
	}
	await act(async () => {
		document.body.querySelector("[data-voice-lock-submit]").click();
	});
	await flush();

	assert.equal(consentCalls, 2, "stale consent triggered refresh");
	const staleAlert = document.body.querySelector(
		'[data-voice-lock-error="consent_version_stale"]',
	);
	assert.ok(
		staleAlert,
		"M1/D9: consent_version_stale alert banner stays visible after consent reload",
	);
	assert.ok(staleAlert.textContent.includes("Privacy disclosure updated"));
});

test("D3 & M3 cold-start: useDraftDictation hydrates Voice Lock config and paints warning frame BEFORE unfiltered text insertion", async (t) => {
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
	globalThis.window.api.desktop.media = async (op) => {
		seenOps.push(op);
		return {
			status: 200,
			kind: "json",
			body: {
				status: 200,
				result: {
					text: "unfiltered staged words",
					provider: "radient",
					status: "completed",
					speaker_isolation: {
						applied: false,
						mode: "voiceprint",
						outcome: "degraded_passthrough",
						degraded: true,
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
		globalThis.window.requestAnimationFrame = prevRaf;
		globalThis.window.cancelAnimationFrame = prevCancelRaf;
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
	});

	await act(async () => {
		root.render(createElement(Harness));
	});
	await flush();

	// M3: cold-start mount hydrated Voice Lock config from daemon settings.
	assert.equal(getVoiceLockConfig().mode, "voiceprint");
	assert.equal(getVoiceLockConfig().failMode, "degraded_passthrough");

	// Start -> wait >250ms -> confirm recording to trigger stt.transcribe.
	await act(async () => {
		await apiRef.start();
	});
	await new Promise((r) => setTimeout(r, 270));
	await act(async () => {
		apiRef.confirm();
	});
	await flush();

	// B1: draft dictation routed through stt.transcribe with composer="true".
	assert.equal(seenOps[0]?.op, "stt.transcribe");
	assert.equal(seenOps[0]?.fields?.composer, "true");

	// D3 intermediate warning-only frame (Frame 1): warning banner IS painted, text NOT yet inserted!
	const bannerFrame1 = container.querySelector(
		'[data-voice-lock-notice="warning"]',
	);
	assert.ok(bannerFrame1, "Frame 1: persistent warning banner is mounted");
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
		container.querySelector(
			'[data-voice-lock-mode-option="voiceprint"] input[type="radio"]',
		).disabled,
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
			"text-left",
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

	// Advance clock well past 10s and invoke any active intervals (there should be none).
	fakeNow += 15_000;
	for (const { fn } of activeIntervals.values()) {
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
		activeIntervals.size,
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

test("Voice Lock files introduce zero client-side ML weights or runtimes", () => {
	const voiceLockFiles = [
		"src/renderer/src/shared/api/local-operator/speech-api.ts",
		"src/renderer/src/shared/api/local-operator/transcription-api.ts",
		"src/renderer/src/shared/lib/voice-lock-dictation.ts",
		"src/renderer/src/shared/lib/voice-lock-recorder.ts",
		"src/renderer/src/features/settings/components/voice-lock-card.tsx",
		"src/renderer/src/features/settings/components/voice-lock-calibration-modal.tsx",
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
