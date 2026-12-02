import { ToggleSetting } from "@shared/components/common/toggle-setting";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useEffect, useRef, useState } from "react";
import type { DaemonStatusSnapshot } from "../../../../../shared/backend-status";

export function OvernightUpdatesSetting() {
	useI18nLocale();
	const preference = window.api?.preferences?.overnightUpdates;
	const [enabled, setEnabled] = useState<boolean | null | undefined>();
	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState(false);
	const revision = useRef(0);
	useEffect(() => {
		if (!preference) return;
		let current = true;
		const refresh = () => {
			const asked = ++revision.current;
			void preference().then(
				(value) => {
					if (current && revision.current === asked) setEnabled(value);
				},
				() => {
					if (current && revision.current === asked) setEnabled(null);
				},
			);
		};
		let last: DaemonStatusSnapshot | undefined;
		const unsubscribe = window.api?.backend?.onStatusChange?.((snapshot) => {
			const changed =
				snapshot.state !== last?.state ||
				snapshot.instanceId !== last?.instanceId;
			last = snapshot;
			if (changed) refresh();
		});
		refresh();
		return () => {
			current = false;
			unsubscribe?.();
		};
	}, [preference]);
	// Do not draw an ON checkbox until main has read a real value. A missing
	// bridge (web clients and older desktops) has no local authority at all.
	if (!preference || enabled === undefined) return null;
	const label = t("ui.settings.overnight_updates.label");
	if (enabled === null)
		return (
			<div>
				<p className="text-body text-ink">{label}</p>
				<p className="text-caption text-ink-muted">
					{t("ui.settings.overnight_updates.unavailable")}
				</p>
			</div>
		);
	return (
		<div className="flex flex-col gap-2">
			<ToggleSetting
				value={enabled}
				label={label}
				description={t("ui.settings.overnight_updates.description")}
				isSaving={saving}
				onChange={async (next) => {
					const savingRevision = ++revision.current;
					setSaving(true);
					setFailed(false);
					try {
						const confirmed = await preference(next);
						if (confirmed !== next) throw new Error("Preference not confirmed");
						if (revision.current === savingRevision) setEnabled(confirmed);
					} catch (error) {
						setFailed(true);
						throw error; // The shared switch rolls back its optimistic value.
					} finally {
						setSaving(false);
					}
				}}
			/>
			{failed && (
				<output className="text-caption text-ink-muted">
					{t("ui.settings.overnight_updates.write_failed")}
				</output>
			)}
		</div>
	);
}
