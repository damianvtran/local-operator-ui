/**
 * (Lives with Settings, not under `features/voice`: it is a registry read and
 * write, and the voice folder is pinned to issue no desktop op but its own four.)
 *
 * SPEED FOR THE STRIP: the daemon's `speech.voice.pace`, read and written
 * through the SAME registry read and write funnel Settings > Speech uses (the
 * `settings.list` query under `backendSettingsKeys.all`, `settings.edit` and
 * `settings.reset` for the write). One cache entry, so the strip and the
 * Settings row never show two answers for one setting.
 *
 * A write is OPTIMISTIC: the control moves at once, the daemon is told, and a
 * refusal puts the old value back and says so. The daemon reads the setting per
 * request, so a change is heard from the next sentence.
 *
 * Nothing is read unless the speech surface is served (`features.tts`): a
 * backend that predates it has no pace row and the control hides its speed half.
 */

import type {
	BackendSetting,
	BackendSettings,
} from "@shared/api/local-operator/desktop-api";
import { desktopResult } from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureState,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { t } from "@shared/i18n";
import { showErrorToast } from "@shared/utils/toast-manager";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import {
	DEFAULT_PACE,
	PACE_SETTING_KEY,
	PROVIDER_SETTING_KEY,
	paceOf,
} from "../voice/voice-controls-model";
import { backendSettingsKeys } from "./components/backend-settings-section";

export type VoicePace = {
	/** The saved pace, or null while unread or when the backend has no such row. */
	pace: number | null;
	/** The speech provider's key (for the range note), or null. */
	provider: string | null;
	/** True once the registry answered with a pace row: the speed half may show. */
	available: boolean;
	setPace: (pace: number) => Promise<void>;
	resetPace: () => Promise<void>;
};

function withValue(
	data: BackendSettings | undefined,
	key: string,
	value: unknown,
): BackendSettings | undefined {
	if (!data) return data;
	return {
		...data,
		settings: data.settings.map((row: BackendSetting) =>
			row.key === key
				? { ...row, value, is_default: value === row.default }
				: row,
		),
	};
}

export function useVoicePace(): VoicePace {
	const queryClient = useQueryClient();
	const capabilities = useDesktopCapabilities();
	const served = desktopFeatureState(capabilities.data, "tts") === "enabled";
	const query = useQuery({
		queryKey: backendSettingsKeys.all,
		queryFn: () => desktopResult<BackendSettings>({ op: "settings.list" }),
		enabled: served,
		staleTime: 10_000,
	});
	const rows = query.data?.settings;
	const paceRow = rows?.find((row) => row.key === PACE_SETTING_KEY);
	const providerRow = rows?.find((row) => row.key === PROVIDER_SETTING_KEY);
	const pace = paceRow ? paceOf(paceRow.value) : null;
	const provider =
		typeof providerRow?.value === "string" ? providerRow.value : null;

	const write = useCallback(
		async (request: () => Promise<unknown>, next: number) => {
			const key = backendSettingsKeys.all;
			const before = queryClient.getQueryData<BackendSettings>(key);
			queryClient.setQueryData<BackendSettings | undefined>(key, (old) =>
				withValue(old, PACE_SETTING_KEY, next),
			);
			try {
				await request();
			} catch {
				// The daemon refused: put the saved value back and say so.
				queryClient.setQueryData(key, before);
				showErrorToast(t("ui.chat.voice.controls_speed_failed"));
			} finally {
				void queryClient.invalidateQueries({ queryKey: key });
			}
		},
		[queryClient],
	);

	const setPace = useCallback(
		(next: number) =>
			write(
				() =>
					desktopResult({
						op: "settings.edit",
						key: PACE_SETTING_KEY,
						value: next,
					}),
				next,
			),
		[write],
	);
	const resetPace = useCallback(
		() =>
			write(
				() => desktopResult({ op: "settings.reset", key: PACE_SETTING_KEY }),
				DEFAULT_PACE,
			),
		[write],
	);

	return {
		pace,
		provider,
		available: paceRow !== undefined,
		setPace,
		resetPace,
	};
}
