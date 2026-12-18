/**
 * Voice volume (Settings > Speech): how loud the assistant's voice is in
 * hands-free voice. The same value the strip's controls panel moves, kept on
 * this computer (`voice-output-store.ts`), applied at once. Absent without the
 * desktop bridge, as the voice switch beside it is.
 *
 * Speed has no row of its own here: it is the daemon's Pace row below, the
 * very setting the strip writes.
 */

import { SliderSetting } from "@shared/components/common/slider-setting";
import { Button } from "@shared/components/ui/button";
import { formatNumber, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { Volume1, Volume2, VolumeX } from "lucide-react";
import type { FC } from "react";
import { bridge } from "../../voice/use-voice-switch";
import {
	DEFAULT_VOLUME,
	VOLUME_PAGE_STEP,
	VOLUME_STEP,
} from "../../voice/voice-controls-model";
import { useVoiceOutputStore } from "../../voice/voice-output-store";

export const VoiceVolumeSetting: FC = () => {
	useI18nLocale();
	const volume = useVoiceOutputStore((s) => s.volume);
	const setVolume = useVoiceOutputStore((s) => s.setVolume);
	const resetVolume = useVoiceOutputStore((s) => s.resetVolume);
	if (!bridge()) return null;
	const Icon = volume <= 0 ? VolumeX : volume < 50 ? Volume1 : Volume2;
	return (
		<div>
			<SliderSetting
				value={volume}
				label={t("ui.settings.speech.voice_volume.label")}
				description={t("ui.settings.speech.voice_volume.description")}
				min={0}
				max={100}
				step={VOLUME_STEP}
				pageStep={VOLUME_PAGE_STEP}
				icon={Icon}
				readout={(value) =>
					t("ui.chat.voice.controls_volume_value", {
						percent: formatNumber(Math.round(value)),
					})
				}
				valueText={(value) =>
					t("ui.settings.speech.voice_volume.valuetext", {
						percent: formatNumber(Math.round(value)),
					})
				}
				onChange={async (value) => setVolume(value)}
				trailing={
					volume !== DEFAULT_VOLUME ? (
						<Button variant="link" size="sm" onClick={resetVolume}>
							{t("ui.chat.voice.controls_reset")}
						</Button>
					) : undefined
				}
			/>
		</div>
	);
};
