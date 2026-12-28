/**
 * Radient Cloud defaults block inside `RadientAccountSection`.
 *
 * - Compute speed radio (`Cheaper` default on desktop / `Faster`), prices read from
 *   server `/cloud/capacity` via `cloudModeDisplayRate` (never hardcoded floats).
 * - Free compute line renders ONLY when server `capacity.free_hours.enabled === true`.
 * - Open Radient billing link opens the console billing page in a user click only.
 */

import type { CloudComputeMode } from "@shared/cloud-types";
import { cloudModeDisplayRate } from "@shared/cloud-types";
import {
	Badge,
	Button,
	RadioGroup,
	RadioGroupItem,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import {
	RADIENT_BILLING_URL,
	openConsolePage,
} from "@shared/utils/radient-account-copy";
import type { FC } from "react";
import { cloudModeLabel } from "./cloud-compute-model";
import { useCloudCapacity } from "./remote-compute-store";

export const CloudDefaultsSettings: FC = () => {
	const locale = useI18nLocale();
	const preferredMode = useCanonicalSessionsStore((s) => s.preferredCloudMode);
	const setPreferredMode = useCanonicalSessionsStore(
		(s) => s.setPreferredCloudMode,
	);
	const capacityQuery = useCloudCapacity(true, { pollMs: 60_000 });
	const capacity = capacityQuery.data ?? null;

	const rateLine = (mode: CloudComputeMode): string | null => {
		// Never quote fallback rates before the vendor's capacity rates answer:
		// Settings shows a price only from the live capacity quote.
		if (capacity === null) return null;
		const rate = cloudModeDisplayRate(mode, capacity, locale);
		if (rate === null) return null;
		return mode === "cheap"
			? t("ui.chat.cloud_session.tier.cheaper_rate", { rate })
			: t("ui.chat.cloud_session.tier.faster_rate", { rate });
	};

	const freeHours = capacity?.freeHours ?? null;
	// Integer hours only: ICU plural expects a whole-hour count (RFC §7.4 3i).
	const freeHoursLeft =
		freeHours?.enabled === true &&
		typeof freeHours.remainingSeconds === "number"
			? Math.max(0, Math.floor(freeHours.remainingSeconds / 3600))
			: null;

	return (
		<div
			data-cloud-defaults-settings=""
			className="mt-8 rounded-md bg-surface p-4"
		>
			<h3 className="text-body-sm font-medium text-ink">
				{t("ui.chat.cloud_session.row.name")}
			</h3>
			<fieldset className="mt-4">
				<legend className="text-body-sm text-ink">
					{t("ui.chat.cloud_session.settings.compute_label")}
				</legend>
				<RadioGroup
					value={preferredMode}
					onValueChange={(next) => {
						if (next === "cheap" || next === "fast") {
							setPreferredMode(next);
						}
					}}
					className="mt-3 flex flex-col gap-2"
				>
					{(["cheap", "fast"] as const).map((mode) => {
						const id = `cloud-default-mode-${mode}`; // i18n: ignore DOM element id, not visible copy
						const rate = rateLine(mode);
						return (
							<label
								key={mode}
								htmlFor={id}
								className="flex cursor-pointer items-start gap-3 rounded-sm px-2 py-2.5 hover:bg-row-hover"
							>
								<RadioGroupItem value={mode} id={id} className="mt-0.5" />
								<span className="flex min-w-0 flex-1 flex-col gap-1">
									<span className="flex items-center gap-2 text-body-sm text-ink">
										<span>{cloudModeLabel(mode)}</span>
										{mode === "cheap" ? (
											<Badge variant="neutral">
												{t("ui.chat.cloud_session.tier.recommended")}
											</Badge>
										) : null}
									</span>
									{rate ? (
										<span className="text-meta text-ink-muted">{rate}</span>
									) : null}
									<span className="text-meta text-ink-muted">
										{mode === "cheap"
											? t("ui.chat.cloud_session.tier.cheaper_desc")
											: t("ui.chat.cloud_session.tier.faster_desc")}
									</span>
								</span>
							</label>
						);
					})}
				</RadioGroup>
			</fieldset>

			{freeHoursLeft !== null ? (
				<p data-cloud-free-hours="" className="mt-4 text-body-sm text-ink">
					{t("ui.chat.cloud_session.allowance.remaining", {
						hours: freeHoursLeft,
					})}
				</p>
			) : null}

			<p className="mt-3 text-meta text-ink-muted">
				{t("ui.chat.cloud_session.tier.billing_note")}
			</p>

			<div className="mt-4">
				<Button
					type="button"
					variant="secondary"
					size="sm"
					onClick={() => openConsolePage(RADIENT_BILLING_URL)}
				>
					{t("ui.chat.cloud_session.remedy.open_billing")}
				</Button>
			</div>
		</div>
	);
};
