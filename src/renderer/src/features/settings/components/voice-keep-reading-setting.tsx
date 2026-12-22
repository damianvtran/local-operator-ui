/**
 * Keep reading while I talk (Settings > Speech): whether the person's own speech
 * or typing may cut the assistant's voice. Off (the default) is today's
 * barge-in: talking stops the reply and drops the waiting summaries. On, the
 * reply keeps playing under the person's voice and the microphone still hears
 * them, so both go on at once.
 *
 * The value is kept on this computer (`voice-output-store.ts`) and pushed to
 * main by the voice controller, like the volume beside it. Absent without the
 * desktop bridge, as the voice switch is.
 */

import { ToggleSetting } from "@shared/components/common/toggle-setting";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import type { FC } from "react";
import { bridge } from "../../voice/use-voice-switch";
import { useVoiceOutputStore } from "../../voice/voice-output-store";

export const VoiceKeepReadingSetting: FC = () => {
	useI18nLocale();
	const keepReading = useVoiceOutputStore((s) => s.keepReading);
	const setKeepReading = useVoiceOutputStore((s) => s.setKeepReading);
	if (!bridge()) return null;
	return (
		<ToggleSetting
			value={keepReading}
			label={t("ui.settings.speech.keep_reading.label")}
			description={t("ui.settings.speech.keep_reading.description")}
			onChange={async (on) => setKeepReading(on)}
		/>
	);
};
