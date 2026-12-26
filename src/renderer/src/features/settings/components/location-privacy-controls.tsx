/**
 * Settings → Privacy → Location access controls.
 *
 * Two write paths, both server-enforced user-origin routes (never the `setting`
 * tool, which is refused via `OPERATOR_ONLY`):
 * 1. `POST /v1/desktop/location-consent` & `/revoke` (`require_desktop`) for
 *    `network_approx` scope grants and remembered device receipt revocation.
 *    Revoke without `block_all` leaves `privacy.location_access` at `"ask"` so
 *    revoking a receipt NEVER traps the user in a hard denial.
 * 2. User settings write (`settings.edit` → `PATCH /v1/settings/privacy.location_*`)
 *    for `privacy.location_access` (`ask`/`allow`/`deny` — `"Block location
 *    requests"` vs `"Allow asking again"`) and `privacy.location_precision`.
 *
 * A choice renders as applied ONLY after the write resolves; failed writes
 * surface an error and revert (`ToggleSetting` reverts on rethrow).
 */

import { ToggleSetting } from "@shared/components/common/toggle-setting";
import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { showErrorToast } from "@shared/utils/toast-manager";
import { MapPin } from "lucide-react";
import { type FC, useCallback, useEffect, useRef, useState } from "react";
import {
	getLocationConsent,
	postLocationConsentRevoke,
	postLocationConsentUpdate,
	setLocationAccessSetting,
	setLocationPrecisionSetting,
} from "../../../shared/api/local-operator/location-api";
import {
	type LocationAccessValue,
	type LocationConsentVM,
	type LocationPrecisionValue,
	normalizeLocationConsent,
} from "./location-privacy-model";
import { SettingsSection } from "./settings-section";

export type LocationPrivacyClient = {
	load: () => Promise<LocationConsentVM>;
	updateConsent: (params: {
		scope: "device_gps" | "network_approx";
		enabled: boolean;
	}) => Promise<unknown>;
	revoke: (params: {
		device_id?: string;
		block_all: boolean;
	}) => Promise<unknown>;
	setAccess: (value: LocationAccessValue) => Promise<unknown>;
	setPrecision: (value: LocationPrecisionValue) => Promise<unknown>;
};

export const defaultLocationPrivacyClient: LocationPrivacyClient = {
	async load() {
		const raw = await getLocationConsent();
		return normalizeLocationConsent(raw);
	},
	updateConsent: (params) => postLocationConsentUpdate(params),
	revoke: (params) => postLocationConsentRevoke(params),
	setAccess: (value) => setLocationAccessSetting(value),
	setPrecision: (value) => setLocationPrecisionSetting(value),
};

export type LocationPrivacyControlsViewProps = {
	state:
		| { kind: "loading" }
		| { kind: "unavailable" }
		| { kind: "ready"; consent: LocationConsentVM };
	busy?: boolean;
	errorText?: string | null;
	onSetAccess?: (value: LocationAccessValue) => void;
	onSetPrecision?: (value: LocationPrecisionValue) => void;
	onNetworkApproxChange?: (enabled: boolean) => Promise<void>;
	onRevokeDevice?: (deviceId: string) => void;
	onRevokeAll?: () => void;
	sectionRef?: React.RefObject<HTMLDivElement>;
};

export const LocationPrivacyControlsView: FC<
	LocationPrivacyControlsViewProps
> = ({
	state,
	busy = false,
	errorText = null,
	onSetAccess,
	onSetPrecision,
	onNetworkApproxChange,
	onRevokeDevice,
	onRevokeAll,
	sectionRef,
}) => {
	useI18nLocale();
	const accessLabel = t("ui.places.settings.access_label");
	const precisionLabel = t("ui.places.settings.precision_label");
	const setting = state.kind === "ready" ? state.consent.setting : null;

	return (
		<SettingsSection
			title={t("ui.places.settings.section_title")}
			icon={MapPin}
			description={t("ui.places.settings.section_description")}
			sectionRef={sectionRef}
			searchSection="privacy"
			searchSectionLabel={t("ui.places.settings.section_title")}
		>
			<div
				data-location-privacy-controls={state.kind}
				className="flex flex-col gap-4"
			>
				{state.kind === "loading" ? (
					<p className="text-meta text-ink-muted">
						{t("ui.places.settings.loading")}
					</p>
				) : null}
				{state.kind === "unavailable" ? (
					<p className="text-meta text-ink-muted">
						{t("ui.places.settings.unavailable")}
					</p>
				) : null}

				{state.kind === "ready" ? (
					<>
						<div className="flex flex-col gap-2">
							<span className="text-body-sm font-medium text-ink">
								{accessLabel}
							</span>
							<fieldset
								aria-label={accessLabel}
								className="m-0 min-w-0 border-0 p-0 flex flex-wrap items-center gap-2"
							>
								{(["ask", "allow"] as const).map((value) => (
									<Button
										key={value}
										type="button"
										size="sm"
										variant={setting === value ? "primary" : "outline"}
										aria-pressed={setting === value}
										disabled={busy}
										onClick={() => onSetAccess?.(value)}
									>
										{value === "ask"
											? t("ui.places.settings.access_ask")
											: t("ui.places.settings.access_allow")}
									</Button>
								))}
								{setting === "deny" ? (
									<Button
										type="button"
										size="sm"
										variant="primary"
										disabled={busy}
										onClick={() => onSetAccess?.("ask")}
									>
										{t("ui.places.settings.allow_asking_again")}
									</Button>
								) : (
									<Button
										type="button"
										size="sm"
										variant="outline"
										aria-pressed={false}
										disabled={busy}
										onClick={() => onSetAccess?.("deny")}
									>
										{t("ui.places.settings.access_deny")}
									</Button>
								)}
							</fieldset>
						</div>

						{onNetworkApproxChange ? (
							<ToggleSetting
								searchRow="privacy.location_network_approx"
								value={state.consent.networkApprox}
								label={t("ui.places.settings.network_approx_label")}
								description={t("ui.places.settings.network_approx_description")}
								onChange={onNetworkApproxChange}
							/>
						) : null}

						<div className="flex flex-col gap-2">
							<span className="text-body-sm font-medium text-ink">
								{precisionLabel}
							</span>
							<fieldset
								aria-label={precisionLabel}
								className="m-0 min-w-0 border-0 p-0 flex flex-wrap items-center gap-2"
							>
								{(["coarse", "balanced", "precise"] as const).map((value) => (
									<Button
										key={value}
										type="button"
										size="sm"
										variant={
											state.consent.precision === value ? "primary" : "outline"
										}
										aria-pressed={state.consent.precision === value}
										disabled={busy}
										onClick={() => onSetPrecision?.(value)}
									>
										{value === "coarse"
											? t("ui.places.settings.precision_coarse")
											: value === "balanced"
												? t("ui.places.settings.precision_balanced")
												: t("ui.places.settings.precision_precise")}
									</Button>
								))}
							</fieldset>
						</div>

						<div className="flex flex-col gap-2">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span className="text-body-sm font-medium text-ink">
									{t("ui.places.settings.remembered_devices")}
								</span>
								{state.consent.devices.some((d) => !d.revoked) ? (
									<Button
										type="button"
										size="sm"
										variant="ghost"
										disabled={busy}
										onClick={() => onRevokeAll?.()}
									>
										{t("ui.places.settings.revoke_all")}
									</Button>
								) : null}
							</div>
							{state.consent.devices.length === 0 ? (
								<p className="text-meta text-ink-muted">
									{t("ui.places.settings.no_devices")}
								</p>
							) : (
								<ul
									className="m-0 flex list-none flex-col gap-2 p-0"
									data-location-devices
								>
									{state.consent.devices.map((device) => (
										<li
											key={device.deviceId}
											data-location-device={device.deviceId}
											className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-sunken px-3 py-2"
										>
											<div className="flex flex-wrap items-center gap-2">
												<span className="text-body-sm text-ink">
													{device.label}
												</span>
												<span
													className={`rounded-sm px-1.5 py-0.5 text-meta ${device.revoked ? "bg-surface text-ink-muted" : "bg-success-wash text-success"}`}
												>
													{device.revoked
														? t("ui.places.settings.revoked_badge")
														: t("ui.places.settings.active_badge")}
												</span>
												{device.lastDeniedAt !== null && !device.revoked ? (
													<span className="text-meta text-ink-muted">
														{t("ui.places.settings.last_denied")}
													</span>
												) : null}
												{device.scopes.includes("device_gps") ? (
													<span className="rounded-sm bg-surface px-1.5 py-0.5 text-meta text-ink-muted">
														{t("ui.places.settings.scope_gps")}
													</span>
												) : null}
												{device.scopes.includes("network_approx") ? (
													<span className="rounded-sm bg-surface px-1.5 py-0.5 text-meta text-ink-muted">
														{t("ui.places.settings.scope_network")}
													</span>
												) : null}
												{device.grantedSurface ? (
													<span className="rounded-sm bg-surface px-1.5 py-0.5 font-mono text-meta text-ink-muted">
														{device.grantedSurface}
													</span>
												) : null}
												{device.grantedAt !== null ? (
													<span className="text-meta text-ink-muted">
														{new Date(device.grantedAt).toLocaleDateString()}
													</span>
												) : null}
											</div>
											{!device.revoked ? (
												<Button
													type="button"
													size="sm"
													variant="outline"
													disabled={busy}
													onClick={() => onRevokeDevice?.(device.deviceId)}
												>
													{t("ui.places.settings.revoke_device")}
												</Button>
											) : null}
										</li>
									))}
								</ul>
							)}
							<p className="text-meta text-ink-muted">
								{t("ui.places.settings.revoke_note")}
							</p>
						</div>
					</>
				) : null}

				{errorText ? (
					<p role="alert" className="text-meta text-danger">
						{errorText}
					</p>
				) : null}
			</div>
		</SettingsSection>
	);
};

export const LocationPrivacyControls: FC<{
	client?: LocationPrivacyClient;
	sectionRef?: React.RefObject<HTMLDivElement>;
}> = ({ client = defaultLocationPrivacyClient, sectionRef }) => {
	const [state, setState] = useState<LocationPrivacyControlsViewProps["state"]>(
		{
			kind: "loading",
		},
	);
	const [busy, setBusy] = useState(false);
	const [errorText, setErrorText] = useState<string | null>(null);
	// Monotonic seq guards so an older in-flight reload/write never overwrites a newer one.
	const opSeqRef = useRef(0);

	const reload = useCallback(
		async (seq: number) => {
			try {
				const consent = await client.load();
				if (seq !== opSeqRef.current) return;
				setState({ kind: "ready", consent });
			} catch {
				if (seq !== opSeqRef.current) return;
				setState({ kind: "unavailable" });
			}
		},
		[client],
	);

	useEffect(() => {
		const seq = ++opSeqRef.current;
		void reload(seq);
		return () => {
			if (opSeqRef.current === seq) opSeqRef.current = seq + 1;
		};
	}, [reload]);

	const runMutation = useCallback(
		async (fn: () => Promise<unknown>, opts?: { rethrow?: boolean }) => {
			const seq = ++opSeqRef.current;
			setBusy(true);
			setErrorText(null);
			try {
				await fn();
				await reload(seq);
				if (seq === opSeqRef.current) setBusy(false);
			} catch (error) {
				if (seq === opSeqRef.current) {
					setBusy(false);
					const message = t("ui.places.settings.save_failed");
					setErrorText(message);
					showErrorToast(message);
				}
				if (opts?.rethrow) throw error;
			}
		},
		[reload],
	);

	return (
		<LocationPrivacyControlsView
			state={state}
			busy={busy}
			errorText={errorText}
			sectionRef={sectionRef}
			onSetAccess={(value) => void runMutation(() => client.setAccess(value))}
			onSetPrecision={(value) =>
				void runMutation(() => client.setPrecision(value))
			}
			onNetworkApproxChange={(enabled) =>
				runMutation(
					() => client.updateConsent({ scope: "network_approx", enabled }),
					{ rethrow: true },
				)
			}
			onRevokeDevice={(deviceId) =>
				void runMutation(() =>
					client.revoke({ device_id: deviceId, block_all: false }),
				)
			}
			onRevokeAll={() =>
				void runMutation(() => client.revoke({ block_all: true }))
			}
		/>
	);
};
