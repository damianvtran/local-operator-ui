import { t } from "@shared/i18n";
import type { Meta, StoryObj } from "@storybook/react";
import { useMemo, useRef } from "react";
import "../../../styles/index.css";
import {
	type LocationPrivacyClient,
	LocationPrivacyControls,
	LocationPrivacyControlsView,
} from "./location-privacy-controls";
import {
	type LocationConsentVM,
	normalizeLocationConsent,
} from "./location-privacy-model";
import { PrivacySectionView } from "./privacy-section";
import { SettingsPanel } from "./settings-panel";

// Real LOP `granted_at` in epoch seconds (Dec 26, 2026): `normalizeLocationConsent`
// converts to ms so the panel renders 2026, never 1970.
const EPOCH_SEC_2026 = 1_798_326_807.708857;

function rawSummary(setting: "ask" | "allow" | "deny" = "ask") {
	const denied = setting === "deny";
	return {
		privacy: {
			location_access: setting,
			location_precision: "balanced",
			location_ip_fallback: false,
		},
		network_approx: false,
		this_device_id: "desktop-local",
		devices: [
			{
				device_id: "desktop-local",
				device_label: "MacBook Pro",
				scopes: denied ? [] : ["device_gps"],
				granted_surface: "local_mac",
				granted_at: EPOCH_SEC_2026,
				revoked: denied,
			},
			{
				device_id: "iphone-15",
				device_label: "Damian’s iPhone",
				scopes: denied ? [] : ["device_gps", "network_approx"],
				granted_surface: "mobile",
				granted_at: EPOCH_SEC_2026 - 3600,
				revoked: denied,
			},
			{
				device_id: "ipad-retired",
				device_label: "Retired iPad",
				scopes: [],
				granted_surface: "mobile",
				granted_at: 1_789_000_000.5,
				revoked: true,
			},
		],
		consent_epoch: 7,
	};
}

const SAMPLE_CONSENT: LocationConsentVM = normalizeLocationConsent(
	rawSummary(),
);

const meta: Meta<typeof LocationPrivacyControlsView> = {
	title: "Settings/Privacy/LocationPrivacyControls",
	component: LocationPrivacyControlsView,
	parameters: { layout: "padded" },
	args: {
		onSetAccess: () => {},
		onSetPrecision: () => {},
		onNetworkApproxChange: async () => {},
		onRevokeDevice: () => {},
		onRevokeAll: () => {},
	},
};

export default meta;

type Story = StoryObj<typeof LocationPrivacyControlsView>;

export const RememberedDevicesLight: Story = {
	args: {
		state: { kind: "ready", consent: SAMPLE_CONSENT },
	},
};

export const BlockedState: Story = {
	args: {
		state: {
			kind: "ready",
			consent: normalizeLocationConsent(rawSummary("deny")),
		},
	},
};

export const DarkRememberedDevices: Story = {
	args: {
		state: { kind: "ready", consent: SAMPLE_CONSENT },
	} as Story["args"],
	decorators: [
		(StoryFn) => {
			if (typeof document !== "undefined") {
				document.documentElement.classList.add("dark");
				document.documentElement.dataset.theme = "localOperatorDark";
			}
			return <StoryFn />;
		},
	],
};

/** Connected component story for the unavailable alert + `Retry` recovery. */
export const Loading: Story = {
	args: {
		state: { kind: "loading" },
	},
};

export const Unavailable: Story = {
	args: {
		state: { kind: "unavailable" },
		onRetry: () => {},
	},
};

export const UnavailableWithRetry: Story = {
	render: function UnavailableRetryStory() {
		const loads = useRef(0);
		const client: LocationPrivacyClient = useMemo(
			() => ({
				load: async () => {
					loads.current += 1;
					if (loads.current === 1) throw new Error("serve unavailable");
					return SAMPLE_CONSENT;
				},
				updateConsent: async () => rawSummary(),
				revoke: async () => rawSummary(),
				setAccess: async () => ({}),
				setPrecision: async () => ({}),
			}),
			[],
		);
		return (
			<div style={{ width: 720 }}>
				<LocationPrivacyControls client={client} />
			</div>
		);
	},
};

/** Connected component story for Block-all inline confirm and stable tri-state. */
export const InteractiveBlockAll: Story = {
	render: function InteractiveBlockAllStory() {
		const current = useRef<"ask" | "deny">("ask");
		const client: LocationPrivacyClient = useMemo(
			() => ({
				load: async () => normalizeLocationConsent(rawSummary(current.current)),
				updateConsent: async () => rawSummary(current.current),
				revoke: async (params) => {
					if (params.block_all) current.current = "deny";
					return rawSummary(current.current);
				},
				setAccess: async (value) => {
					current.current = value === "deny" ? "deny" : "ask";
					return {};
				},
				setPrecision: async () => ({}),
			}),
			[],
		);
		return (
			<div style={{ width: 720 }}>
				<LocationPrivacyControls client={client} />
			</div>
		);
	},
};

/** Real `SettingsPanel` + real sibling `PrivacySectionView` block + connected
 * `LocationPrivacyControls`: measures true section gap and h2/h3 hierarchy. */
export const InPrivacyPanel: Story = {
	render: function InPrivacyPanelStory() {
		const settingRef = useRef<"ask" | "deny">("ask");
		const client: LocationPrivacyClient = useMemo(
			() => ({
				load: async () =>
					normalizeLocationConsent(rawSummary(settingRef.current)),
				updateConsent: async () => rawSummary(settingRef.current),
				revoke: async (params) => {
					// Mirror LOP revoke_all: block_all sets privacy.location_access="deny".
					if (params.block_all) settingRef.current = "deny";
					return rawSummary(settingRef.current);
				},
				setAccess: async () => ({}),
				setPrecision: async () => ({}),
			}),
			[],
		);
		return (
			<div className="w-full bg-canvas p-6">
				<SettingsPanel
					id="privacy"
					active
					title={t("ui.settings.privacy.title")}
				>
					<PrivacySectionView
						optedIn={false}
						launchAllows={true}
						onChange={async () => {}}
					/>
					<LocationPrivacyControls client={client} />
				</SettingsPanel>
			</div>
		);
	},
};
