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
		assert.equal(sentOps[0].op, "transcription.create");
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
		{ attendedComposer: true },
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
		{ attendedComposer: true },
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
		{ attendedComposer: true },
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

	// degraded_passthrough under failMode="degraded_passthrough" on unattended path -> STILL FAIL CLOSED
	const unattendedReject = evaluateTranscriptionVoiceLock(
		degradedPayload,
		{ ...voiceprintCfg, failMode: "degraded_passthrough" },
		"unattended",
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

	// Record Step 1 (start -> stop)
	await act(async () => {
		step1Btn.click();
	});
	await flush();
	await act(async () => {
		step1Btn.click();
	});
	await flush();

	// Record Step 2 (start -> stop)
	const step2Btn = document.body.querySelector(
		"[data-voice-lock-record-step2]",
	);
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
	const submitBtn = document.body.querySelector("[data-voice-lock-submit]");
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

	// Delete Profile (two-step confirmation)
	const deleteBtn = container.querySelector("[data-voice-lock-delete]");
	await act(async () => {
		deleteBtn.click();
	});
	await flush();
	const confirmDeleteBtn = container.querySelector(
		"[data-voice-lock-confirm-delete]",
	);
	await act(async () => {
		confirmDeleteBtn.click();
	});
	await flush();
	assert.ok(
		mediaOps.some(
			(m) => m.op === "voice_profile.delete" && m.profileId === "vp_calibrated",
		),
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
// 5. Zero client-side ML weights / runtime dependencies guard
// ---------------------------------------------------------------------------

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
