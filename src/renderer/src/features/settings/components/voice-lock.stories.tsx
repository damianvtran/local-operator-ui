/**
 * Storybook frames for the Voice Lock card and guided walkthrough dialog.
 *
 * Covers the uncalibrated and calibrated Voice Lock card states (including the
 * live Test Mic matched result meter) plus every walkthrough dialog stage
 * (Consent, Step 1 Speaking with live synthetic waveform preview, Quality
 * Retry coaching, Saving, and Done) so Light and Dark themes can be inspected
 * directly without live microphone hardware.
 */

import type { BackendSetting } from "@shared/api/local-operator/desktop-api";
import type {
	VoiceProfile,
	VoiceProfileConsent,
	VoiceProfileTestResult,
} from "@shared/api/local-operator/types";
import { t } from "@shared/i18n";
import { VOICE_LOCK_SETTING_KEYS } from "@shared/lib/voice-lock-dictation";
import type { Meta, StoryObj } from "@storybook/react";
import type { FC } from "react";
import {
	VoiceLockCalibrationModal,
	type VoiceLockModalStoryPreview,
} from "./voice-lock-calibration-modal";
import { VoiceLockCard } from "./voice-lock-card";

const STORY_CONSENT: VoiceProfileConsent = {
	consent_version: "2026-12-16.v1",
	zero_retention_mode: false,
	inactivity_expiry_months: 12,
	max_profiles: 3,
	max_samples_per_profile: 8,
	disclosure: {
		summary:
			"Voice Lock stores an encrypted mathematical voiceprint of your speech so dictation filters out nearby speakers.",
		enrollment_processing:
			"Enrollment audio clips are processed strictly in memory to extract your speaker embedding and are discarded immediately.",
		storage_and_encryption:
			"Your voiceprint vectors are encrypted at rest with per-account keys and never shared across accounts.",
		retention_and_erasure:
			"Delete your profile at any time from Settings to erase all stored voiceprint vectors immediately.",
		batch_scratch_handling:
			"Dictation audio is held only for the duration of the transcription request and never used to train models.",
		transcription_vendor_terms:
			"Filtered speech is transcribed under Radient speech privacy terms.",
	},
};

const STORY_PROFILE: VoiceProfile = {
	id: "vp_story_primary",
	label: "My Voice",
	sensitivity: "standard",
	is_default: true,
	model_id: "wespeaker-ecapa-tdnn512-lm-v1",
	vector_dim: 192,
	vector_count: 2,
	consent_version: "2026-12-16.v1",
	created_at: "2026-12-16T10:00:00Z",
	updated_at: "2026-12-16T10:00:00Z",
};

const STORY_MATCHED_TEST: VoiceProfileTestResult = {
	profile_id: STORY_PROFILE.id,
	model_id: STORY_PROFILE.model_id,
	sensitivity: "standard",
	score: 0.87,
	threshold: 0.65,
	matched: true,
	preset_matches: { relaxed: true, standard: true, strict: true },
	snr_db: 23.4,
	voiced_secs: 3.2,
	duration_secs: 3.7,
};

function makeStorySetting(
	key: string,
	kind: BackendSetting["kind"],
	value: string,
	defaultValue: string,
): BackendSetting {
	return {
		key,
		section: "speech",
		label: key,
		kind,
		help: "",
		value,
		default: defaultValue,
		is_default: value === defaultValue,
		minimum: null,
		maximum: null,
		members: [],
		choices: [],
		empty_unsets: false,
		redacted: false,
	};
}

function makeStorySettings(mode: "off" | "voiceprint"): BackendSetting[] {
	return [
		makeStorySetting(VOICE_LOCK_SETTING_KEYS.mode, "enum", mode, "off"),
		makeStorySetting(
			VOICE_LOCK_SETTING_KEYS.sensitivity,
			"enum",
			"standard",
			"standard",
		),
		makeStorySetting(
			VOICE_LOCK_SETTING_KEYS.profileId,
			"text",
			mode === "voiceprint" ? STORY_PROFILE.id : "default",
			"default",
		),
		makeStorySetting(
			VOICE_LOCK_SETTING_KEYS.failMode,
			"enum",
			"degraded_passthrough",
			"degraded_passthrough",
		),
	];
}

function installStoryBridge(options: { calibrated: boolean }) {
	if (typeof window === "undefined") return;
	const ok = (result: unknown) => ({
		status: 200,
		body: { status: 200, message: "ok", result },
	});
	const page = window as unknown as {
		api?: {
			backend?: Record<string, unknown>;
			desktop?: {
				request: (req: { op?: string }) => Promise<unknown>;
				media: (req: { op?: string }) => Promise<unknown>;
			};
		};
	};
	const api = page.api ?? {};
	page.api = api;
	api.backend = {
		getStatus: async () => ({ state: "attached", url: "http://127.0.0.1:9/" }),
	};
	api.desktop = {
		request: async (req) => {
			switch (req?.op) {
				case "capabilities":
					return ok({
						desktop_contract: 1,
						desktop_available: true,
						desktop_auth: "bearer",
						features: { settings: 1, auth: 1, voice: 2, tts: 1, radient: 1 },
					});
				case "voice.status":
					return ok({
						active: null,
						provider: options.calibrated ? "radient" : null,
						providers: {
							radient: { ready: true, reason: null },
							elevenlabs: { ready: false, reason: null },
						},
					});
				default:
					return ok({});
			}
		},
		media: async (req) => {
			if (req?.op === "voice_profile.list") {
				return {
					status: 200,
					kind: "json",
					body: {
						result: { profiles: options.calibrated ? [STORY_PROFILE] : [] },
					},
				};
			}
			if (req?.op === "voice_profile.consent") {
				return {
					status: 200,
					kind: "json",
					body: { result: STORY_CONSENT },
				};
			}
			return { status: 200, kind: "json", body: { result: {} } };
		},
	};
}

const CardFrame: FC<{ calibrated: boolean }> = ({ calibrated }) => {
	installStoryBridge({ calibrated });
	return (
		<div className="min-h-screen bg-canvas p-8">
			<div className="mx-auto flex w-full max-w-4xl flex-col gap-6">
				<VoiceLockCard
					settings={makeStorySettings(calibrated ? "voiceprint" : "off")}
					hasRadientSession={true}
					onSettingsChanged={async () => {}}
					initialTestResult={calibrated ? STORY_MATCHED_TEST : null}
				/>
			</div>
		</div>
	);
};

const ModalFrame: FC<{ preview: VoiceLockModalStoryPreview }> = ({
	preview,
}) => {
	installStoryBridge({ calibrated: false });
	return (
		<div className="min-h-screen bg-canvas p-8">
			<VoiceLockCalibrationModal
				open={true}
				mode="enroll"
				defaultSensitivity="standard"
				onOpenChange={() => {}}
				onSuccess={() => {}}
				storyPreview={preview}
			/>
		</div>
	);
};

const meta: Meta = {
	title: "Settings/Voice Lock",
	parameters: { layout: "fullscreen" },
};
export default meta;

type Story = StoryObj;

export const CardUncalibrated: Story = {
	render: () => <CardFrame calibrated={false} />,
};

export const CardCalibrated: Story = {
	render: () => <CardFrame calibrated={true} />,
};

export const ModalConsent: Story = {
	render: () => (
		<ModalFrame
			preview={{
				stage: "consent",
				consent: STORY_CONSENT,
				consentAccepted: false,
				termsOpen: false,
			}}
		/>
	),
};

export const ModalStep1Speaking: Story = {
	render: () => (
		<ModalFrame
			preview={{
				stage: "step1",
				captureState: "speaking",
				voicedMs: 1750,
				waveformLevel: 0.72,
			}}
		/>
	),
};

export const ModalQualityRetry: Story = {
	render: () => (
		<ModalFrame
			preview={{
				stage: "step1",
				captureState: "retry",
				retryErrorCode: "enrollment_low_snr",
				retryCoaching: t("ui.settings.speech.voice_lock.enrollment_error", {
					code: "enrollment_low_snr",
				}),
				otherClipSavedNotice: true,
			}}
		/>
	),
};

export const ModalSaving: Story = {
	render: () => (
		<ModalFrame
			preview={{
				stage: "saving",
				showSpinnerImmediate: true,
			}}
		/>
	),
};

export const ModalDone: Story = {
	render: () => (
		<ModalFrame
			preview={{
				stage: "done",
				radientProviderSelected: true,
			}}
		/>
	),
};
