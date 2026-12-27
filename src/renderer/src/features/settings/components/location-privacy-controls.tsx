/**
 * Settings → Privacy → Location access controls.
 *
 * Two write paths, both server-enforced user-origin routes (never the `setting`
 * tool, which is refused via `OPERATOR_ONLY`):
 * 1. `POST /v1/desktop/location-consent` & `/revoke` (`require_desktop`) for the
 *    `network_approx` scope setting and remembered device receipt revocation
 *    (renderer NEVER mints `device_gps` receipts — S-2). Revoke without
 *    `block_all` leaves `privacy.location_access` at `"ask"`.
 * 2. User settings write (`settings.edit` → `PATCH /v1/settings/privacy.location_*`)
 *    for `privacy.location_access` (`ask`/`allow`/`deny`) and
 *    `privacy.location_precision`.
 *
 * UX & state rules (D4, D10, D11):
 * - The 3 `Location access` options keep constant labels and `aria-pressed` —
 *   active mode is `variant="primary"`, never a morphing `"Allow asking again"`.
 * - `Block location on all devices` is `danger` weight behind a two-step inline
 *   confirmation (never `window.confirm`).
 * - Mutations serialize per action key, keep their triggering button mounted and
 *   focused (`aria-busy` + inline `Spinner`, never `disabled` on the focused
 *   trigger), and scope busy state to that key/row rather than locking the panel.
 * - `updateConsent`/`revoke` POST responses already carry the server summary and
 *   are applied directly (one write = one network write, no extra `load()`).
 */

import { Spinner } from "@shared/components/common/spinner";
import { ToggleSetting } from "@shared/components/common/toggle-setting";
import { Button } from "@shared/components/ui";
import { formatDate, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { showErrorToast } from "@shared/utils/toast-manager";
import { MapPin } from "lucide-react";
import {
	type FC,
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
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
	type LocationDeviceVM,
	type LocationPrecisionValue,
	normalizeLocationConsent,
} from "./location-privacy-model";
import { SettingsSection } from "./settings-section";

export type LocationPrivacyClient = {
	load: () => Promise<LocationConsentVM>;
	updateConsent: (params: {
		scope: "network_approx";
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
	updateConsent: (params) =>
		postLocationConsentUpdate({
			scope: "network_approx",
			enabled: params.enabled,
		}),
	revoke: (params) => postLocationConsentRevoke(params),
	setAccess: (value) => setLocationAccessSetting(value),
	setPrecision: (value) => setLocationPrecisionSetting(value),
};

export type LocationPrivacyControlsViewProps = {
	state:
		| { kind: "loading" }
		| { kind: "unavailable" }
		| { kind: "ready"; consent: LocationConsentVM };
	/** Single pending action key (kept for simple callers/stories). */
	pendingKey?: string | null;
	/** Set of pending action keys (multi-row independent busy state). */
	pendingKeys?: ReadonlySet<string>;
	/** Legacy busy prop accepted for type compatibility; never disables all buttons. */
	busy?: boolean;
	errorText?: string | null;
	onSetAccess?: (value: LocationAccessValue) => void;
	onSetPrecision?: (value: LocationPrecisionValue) => void;
	onNetworkApproxChange?: (enabled: boolean) => Promise<void>;
	onRevokeDevice?: (deviceId: string) => void;
	onRevokeAll?: () => void;
	onRetry?: () => void;
	sectionRef?: RefObject<HTMLDivElement>;
};

const NUMERIC_STAMP_RE = /^\d+(\.\d+)?$/;
const EMPTY_PENDING: ReadonlySet<string> = new Set();

function surfaceLabelFor(surface: string | null): string | null {
	if (!surface) return null;
	const key = surface.toLowerCase();
	if (key === "desktop" || key === "local_mac" || key === "macos") {
		return t("ui.places.settings.surface_desktop");
	}
	if (key === "mobile" || key === "ios" || key === "android") {
		return t("ui.places.settings.surface_mobile");
	}
	if (key === "web" || key === "browser") {
		return t("ui.places.settings.surface_web");
	}
	return t("ui.places.settings.surface_other");
}

/** Formats an epoch-ms (already normalized by model) or ISO date into locale medium date. */
export function formatGrantedDate(
	value: string | number | null,
): string | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== "string" && typeof value !== "number") return null;
	let ms: number;
	if (typeof value === "number") {
		if (!Number.isFinite(value) || value <= 0) return null;
		ms = value < 1e11 ? Math.round(value * 1000) : value;
	} else {
		const trimmed = value.trim();
		if (NUMERIC_STAMP_RE.test(trimmed)) {
			const n = Number(trimmed);
			if (!Number.isFinite(n) || n <= 0) return null;
			ms = n < 1e11 ? Math.round(n * 1000) : n;
		} else {
			const parsed = Date.parse(trimmed);
			if (!Number.isFinite(parsed)) return null;
			ms = parsed;
		}
	}
	const date = new Date(ms);
	if (!Number.isFinite(date.getTime())) return null;
	return formatDate(date, { dateStyle: "medium" });
}

function DeviceRowContent({
	device,
	thisDeviceId,
	revokePending,
	onRevokeDevice,
}: {
	device: LocationDeviceVM;
	thisDeviceId?: string | null;
	revokePending: boolean;
	onRevokeDevice?: (deviceId: string) => void;
}) {
	const grantedLabel = formatGrantedDate(device.grantedAt);
	const surfaceLabel = surfaceLabelFor(device.grantedSurface);
	return (
		<>
			<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
				<span className="text-body-sm text-ink [overflow-wrap:anywhere]">
					{device.label}
				</span>
				{device.revoked ? (
					<span className="rounded-sm bg-surface px-1.5 py-0.5 text-meta text-ink-muted">
						{t("ui.places.settings.revoked_badge")}
					</span>
				) : thisDeviceId && device.deviceId === thisDeviceId ? (
					<span className="rounded-sm bg-success-wash px-1.5 py-0.5 text-meta text-success">
						{t("ui.places.settings.this_device")}
					</span>
				) : null}
				{device.lastDeniedAt !== null && !device.revoked ? (
					<span className="text-meta text-ink-muted">
						{t("ui.places.settings.last_denied")}
					</span>
				) : null}
				{!device.revoked && device.scopes.includes("device_gps") ? (
					<span className="rounded-sm bg-surface px-1.5 py-0.5 text-meta text-ink-muted">
						{t("ui.places.settings.scope_gps")}
					</span>
				) : null}
				{!device.revoked && device.scopes.includes("network_approx") ? (
					<span className="rounded-sm bg-surface px-1.5 py-0.5 text-meta text-ink-muted">
						{t("ui.places.settings.scope_network")}
					</span>
				) : null}
				{surfaceLabel ? (
					<span className="text-meta text-ink-muted">{surfaceLabel}</span>
				) : null}
				{grantedLabel ? (
					<span className="text-meta text-ink-muted">
						{t("ui.places.settings.granted_at", { date: grantedLabel })}
					</span>
				) : null}
			</div>
			{!device.revoked ? (
				<Button
					type="button"
					size="sm"
					variant="outline"
					aria-busy={revokePending || undefined}
					data-location-revoke={device.deviceId}
					onClick={() => onRevokeDevice?.(device.deviceId)}
				>
					{revokePending ? <Spinner size="xs" /> : null}
					{t("ui.places.settings.revoke_device")}
				</Button>
			) : null}
		</>
	);
}

export const LocationPrivacyControlsView: FC<
	LocationPrivacyControlsViewProps
> = ({
	state,
	pendingKey = null,
	pendingKeys,
	errorText = null,
	onSetAccess,
	onSetPrecision,
	onNetworkApproxChange,
	onRevokeDevice,
	onRevokeAll,
	onRetry,
	sectionRef,
}) => {
	useI18nLocale();
	const [confirmBlockAll, setConfirmBlockAll] = useState(false);
	const accessLabel = t("ui.places.settings.access_label");
	const precisionLabel = t("ui.places.settings.precision_label");
	const setting = state.kind === "ready" ? state.consent.setting : null;
	const isPending = (key: string) =>
		pendingKey === key || (pendingKeys ? pendingKeys.has(key) : false);

	const activeDevices =
		state.kind === "ready"
			? state.consent.devices.filter((d) => !d.revoked)
			: [];
	const revokedDevices =
		state.kind === "ready"
			? state.consent.devices.filter((d) => d.revoked)
			: [];
	const blockAllPending = isPending("block_all");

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
					<output className="block text-body-sm text-ink-muted">
						{t("ui.places.settings.loading")}
					</output>
				) : null}
				{state.kind === "unavailable" ? (
					<div
						role="alert"
						className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-surface px-3 py-2.5"
						data-location-unavailable
					>
						<p className="m-0 text-body-sm text-ink">
							{t("ui.places.settings.unavailable")}
						</p>
						<Button
							type="button"
							size="sm"
							variant="outline"
							onClick={() => onRetry?.()}
							data-location-retry
						>
							{t("ui.common.actions.retry")}
						</Button>
					</div>
				) : null}

				{state.kind === "ready" ? (
					<>
						<div className="flex flex-col gap-2">
							<span className="text-body-sm font-medium text-ink">
								{accessLabel}
							</span>
							<fieldset
								aria-label={accessLabel}
								className="m-0 flex min-w-0 flex-wrap items-center gap-2 border-0 p-0"
							>
								{(["ask", "allow", "deny"] as const).map((value) => {
									const key = ["access", value].join(":");
									const saving = isPending(key);
									return (
										<Button
											key={value}
											type="button"
											size="sm"
											variant={
												setting === value
													? value === "deny"
														? "danger"
														: "primary"
													: "outline"
											}
											aria-pressed={setting === value}
											aria-busy={saving || undefined}
											data-location-access={value}
											onClick={() => {
												if (!saving) onSetAccess?.(value);
											}}
										>
											{saving ? <Spinner size="xs" /> : null}
											{value === "ask"
												? t("ui.places.settings.access_ask")
												: value === "allow"
													? t("ui.places.settings.access_allow")
													: t("ui.places.settings.access_deny")}
										</Button>
									);
								})}
							</fieldset>
							{setting === "deny" ? (
								<p className="m-0 text-meta text-ink-muted">
									{t("ui.places.settings.access_blocked_hint")}
								</p>
							) : null}
						</div>

						{onNetworkApproxChange ? (
							<ToggleSetting
								searchRow="privacy.location_network_approx"
								value={state.consent.networkApprox}
								label={t("ui.places.settings.network_approx_label")}
								description={t("ui.places.settings.network_approx_description")}
								isSaving={isPending("network_approx")}
								savingInPlace
								onChange={onNetworkApproxChange}
							/>
						) : null}

						<div className="flex flex-col gap-2">
							<span className="text-body-sm font-medium text-ink">
								{precisionLabel}
							</span>
							<fieldset
								aria-label={precisionLabel}
								className="m-0 flex min-w-0 flex-wrap items-center gap-2 border-0 p-0"
							>
								{(["coarse", "balanced", "precise"] as const).map((value) => {
									const key = ["precision", value].join(":");
									const saving = isPending(key);
									return (
										<Button
											key={value}
											type="button"
											size="sm"
											variant={
												state.consent.precision === value
													? "primary"
													: "outline"
											}
											aria-pressed={state.consent.precision === value}
											aria-busy={saving || undefined}
											onClick={() => {
												if (!saving) onSetPrecision?.(value);
											}}
										>
											{saving ? <Spinner size="xs" /> : null}
											{value === "coarse"
												? t("ui.places.settings.precision_coarse")
												: value === "balanced"
													? t("ui.places.settings.precision_balanced")
													: t("ui.places.settings.precision_precise")}
										</Button>
									);
								})}
							</fieldset>
						</div>

						<div className="flex flex-col gap-2">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span className="text-body-sm font-medium text-ink">
									{t("ui.places.settings.remembered_devices")}
									<span className="ml-1.5 font-normal text-ink-muted">
										({activeDevices.length})
									</span>
								</span>
								{activeDevices.length > 0 ? (
									<Button
										type="button"
										size="sm"
										variant="danger"
										aria-busy={blockAllPending || undefined}
										data-location-block-all
										onClick={() => setConfirmBlockAll(true)}
									>
										{blockAllPending ? <Spinner size="xs" /> : null}
										{t("ui.places.settings.revoke_all")}
									</Button>
								) : null}
							</div>
							{confirmBlockAll ? (
								<div
									data-location-block-all-confirm
									className="flex flex-wrap items-center gap-2 rounded-md bg-sunken px-3 py-2"
								>
									<span className="min-w-0 flex-1 text-body-sm text-ink">
										{t("ui.places.settings.block_all_confirm")}
									</span>
									<Button
										type="button"
										size="sm"
										variant="danger"
										onClick={() => {
											setConfirmBlockAll(false);
											onRevokeAll?.();
										}}
										data-location-block-all-confirm-yes
									>
										{t("ui.common.actions.confirmation_modal.confirm")}
									</Button>
									<Button
										type="button"
										size="sm"
										variant="outline"
										onClick={() => setConfirmBlockAll(false)}
										data-location-block-all-confirm-no
									>
										{t("ui.common.actions.cancel")}
									</Button>
								</div>
							) : null}
							{activeDevices.length === 0 ? (
								<p className="m-0 text-meta text-ink-muted">
									{t("ui.places.settings.no_devices")}
								</p>
							) : (
								<ul
									className="m-0 flex list-none flex-col gap-2 p-0"
									data-location-devices
								>
									{activeDevices.map((device) => {
										const revokeKey = ["revoke", device.deviceId].join(":");
										const revokePending = isPending(revokeKey);
										return (
											<li
												key={device.deviceId}
												data-location-device={device.deviceId}
												aria-busy={revokePending || undefined}
												className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-sunken px-3 py-2"
											>
												<DeviceRowContent
													device={device}
													thisDeviceId={state.consent.thisDeviceId}
													revokePending={revokePending}
													onRevokeDevice={onRevokeDevice}
												/>
											</li>
										);
									})}
								</ul>
							)}
							{revokedDevices.length > 0 ? (
								<details
									className="text-meta text-ink-muted"
									data-location-revoked-details
								>
									<summary className="cursor-pointer">
										{t("ui.places.settings.revoked_devices_summary", {
											count: String(revokedDevices.length),
										})}
									</summary>
									<ul className="m-0 mt-2 flex list-none flex-col gap-2 p-0">
										{revokedDevices.map((device) => (
											<li
												key={device.deviceId}
												data-location-revoked-device={device.deviceId}
												className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-sunken px-3 py-2"
											>
												<DeviceRowContent
													device={device}
													thisDeviceId={state.consent.thisDeviceId}
													revokePending={false}
												/>
											</li>
										))}
									</ul>
								</details>
							) : null}
							<p className="m-0 text-meta text-ink-muted">
								{t("ui.places.settings.revoke_note")}
							</p>
						</div>
					</>
				) : null}

				{errorText ? (
					<p role="alert" className="m-0 text-meta text-danger">
						{errorText}
					</p>
				) : null}
			</div>
		</SettingsSection>
	);
};

function isConsentSummaryLike(value: unknown): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return (
		"privacy" in value ||
		"devices" in value ||
		"receipts" in value ||
		"setting" in value ||
		"privacy_location_access" in value ||
		"network_approx" in value
	);
}

export const LocationPrivacyControls: FC<{
	client?: LocationPrivacyClient;
	sectionRef?: RefObject<HTMLDivElement>;
}> = ({ client = defaultLocationPrivacyClient, sectionRef }) => {
	const [state, setState] = useState<LocationPrivacyControlsViewProps["state"]>(
		{
			kind: "loading",
		},
	);
	const [pendingKeys, setPendingKeys] =
		useState<ReadonlySet<string>>(EMPTY_PENDING);
	const [errorText, setErrorText] = useState<string | null>(null);
	// Monotonic seq guards so an older in-flight reload/write never overwrites a newer one.
	const opSeqRef = useRef(0);
	const activeCountsRef = useRef<Map<string, number>>(new Map());
	// Per-key promise chains order concurrent writes on the same key server-side.
	const chainsRef = useRef<Map<string, Promise<unknown>>>(new Map());
	const stateRef = useRef(state);
	stateRef.current = state;

	const reload = useCallback(
		async (seq: number) => {
			try {
				const loaded = await client.load();
				if (seq !== opSeqRef.current) return;
				// `load()` contract is `LocationConsentVM`; tolerate a custom client handing
				// back a raw LOP summary by normalizing rather than rendering undefined keys.
				const isVm =
					loaded &&
					typeof loaded === "object" &&
					"setting" in loaded &&
					Array.isArray((loaded as { devices?: unknown }).devices) &&
					(loaded as { devices: unknown[] }).devices.every(
						(d) => d && typeof d === "object" && "deviceId" in d,
					);
				const consent = isVm ? loaded : normalizeLocationConsent(loaded);
				stateRef.current = { kind: "ready", consent };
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

	const retry = useCallback(() => {
		const seq = ++opSeqRef.current;
		setState({ kind: "loading" });
		setErrorText(null);
		void reload(seq);
	}, [reload]);

	const applyLocalSetting = useCallback((patch: Partial<LocationConsentVM>) => {
		const prev = stateRef.current;
		if (prev.kind !== "ready") return;
		const nextConsent: LocationConsentVM = { ...prev.consent, ...patch };
		stateRef.current = { kind: "ready", consent: nextConsent };
		setState({ kind: "ready", consent: nextConsent });
	}, []);

	const runMutation = useCallback(
		(
			key: string,
			fn: () => Promise<unknown>,
			applyResult: (result: unknown) => void,
			opts?: { rethrow?: boolean },
		): Promise<void> => {
			const run = async (): Promise<void> => {
				activeCountsRef.current.set(
					key,
					(activeCountsRef.current.get(key) ?? 0) + 1,
				);
				setPendingKeys(new Set(activeCountsRef.current.keys()));
				const seq = ++opSeqRef.current;
				setErrorText(null);
				try {
					const result = await fn();
					applyResult(result);
				} catch (error) {
					if (seq === opSeqRef.current || opts?.rethrow) {
						const message = t("ui.places.settings.save_failed");
						setErrorText(message);
						showErrorToast(message);
					}
					if (opts?.rethrow) throw error;
				} finally {
					const next = (activeCountsRef.current.get(key) ?? 1) - 1;
					if (next <= 0) activeCountsRef.current.delete(key);
					else activeCountsRef.current.set(key, next);
					setPendingKeys(new Set(activeCountsRef.current.keys()));
				}
			};

			const prevChain = chainsRef.current.get(key) ?? Promise.resolve();
			const chained = prevChain.then(run, run);
			chainsRef.current.set(
				key,
				chained.catch(() => undefined),
			);
			return chained;
		},
		[],
	);

	const applyConsentSummary = useCallback(
		(fallbackSetting: { access: unknown; precision: unknown }) =>
			(result: unknown) => {
				if (isConsentSummaryLike(result)) {
					const unwrapped =
						result &&
						typeof result === "object" &&
						"result" in result &&
						(result as { result?: unknown }).result !== undefined
							? (result as { result: unknown }).result
							: result;
					const consent = normalizeLocationConsent(unwrapped, fallbackSetting);
					stateRef.current = { kind: "ready", consent };
					setState({ kind: "ready", consent });
				} else {
					// Fallback only when server did not return a summary body.
					void reload(opSeqRef.current);
				}
			},
		[reload],
	);

	const handleNetworkApprox = useCallback(
		(enabled: boolean) =>
			runMutation(
				"network_approx",
				() => client.updateConsent({ scope: "network_approx", enabled }),
				(result) => {
					const prev = stateRef.current;
					const fallback = {
						access: prev.kind === "ready" ? prev.consent.setting : "ask",
						precision:
							prev.kind === "ready" ? prev.consent.precision : "balanced",
					};
					applyConsentSummary(fallback)(result);
					// Ensure switch reflects confirmed write even if summary omitted flag.
					applyLocalSetting(
						isConsentSummaryLike(result) ? {} : { networkApprox: enabled },
					);
				},
				{ rethrow: true },
			),
		[applyConsentSummary, applyLocalSetting, client, runMutation],
	);

	return (
		<LocationPrivacyControlsView
			state={state}
			pendingKeys={pendingKeys}
			errorText={errorText}
			sectionRef={sectionRef}
			onRetry={retry}
			onSetAccess={(value) =>
				void runMutation(
					["access", value].join(":"),
					() => client.setAccess(value),
					() => {
						const prev = stateRef.current;
						if (prev.kind !== "ready") return;
						applyLocalSetting({
							setting: value,
							epoch: prev.consent.epoch + 1,
							...(value === "deny"
								? {
										devices: prev.consent.devices.map((d) => ({
											...d,
											revoked: true,
											scopes: [],
										})),
									}
								: {}),
						});
					},
				)
			}
			onSetPrecision={(value) =>
				void runMutation(
					["precision", value].join(":"),
					() => client.setPrecision(value),
					() => applyLocalSetting({ precision: value }),
				)
			}
			onNetworkApproxChange={handleNetworkApprox}
			onRevokeDevice={(deviceId) =>
				void runMutation(
					["revoke", deviceId].join(":"),
					() => client.revoke({ device_id: deviceId, block_all: false }),
					applyConsentSummary({
						access:
							stateRef.current.kind === "ready"
								? stateRef.current.consent.setting
								: "ask",
						precision:
							stateRef.current.kind === "ready"
								? stateRef.current.consent.precision
								: "balanced",
					}),
				)
			}
			onRevokeAll={() =>
				void runMutation(
					"block_all",
					() => client.revoke({ block_all: true }),
					applyConsentSummary({
						access: "deny",
						precision:
							stateRef.current.kind === "ready"
								? stateRef.current.consent.precision
								: "balanced",
					}),
				)
			}
		/>
	);
};
