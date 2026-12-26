import type { Meta, StoryObj } from "@storybook/react";
import "../../../styles/index.css";
import { LocationPrivacyControlsView } from "./location-privacy-controls";
import type { LocationConsentVM } from "./location-privacy-model";

const SAMPLE_CONSENT: LocationConsentVM = {
	setting: "ask",
	precision: "balanced",
	networkApprox: false,
	ipFallback: false,
	epoch: 7,
	devices: [
		{
			deviceId: "desktop-local",
			label: "MacBook Pro",
			scopes: ["device_gps"],
			grantedSurface: "desktop",
			grantedAt: 1_790_000_000_000,
			lastDeniedAt: null,
			revoked: false,
		},
		{
			deviceId: "browser-chrome",
			label: "Chrome on Damian’s Mac",
			scopes: ["device_gps", "network_approx"],
			grantedSurface: "web",
			grantedAt: 1_790_000_100_000,
			lastDeniedAt: null,
			revoked: false,
		},
		{
			deviceId: "iphone-15",
			label: "Damian’s iPhone",
			scopes: ["device_gps"],
			grantedSurface: "mobile",
			grantedAt: 1_789_000_000_000,
			lastDeniedAt: null,
			revoked: true,
		},
	],
};

const meta: Meta<typeof LocationPrivacyControlsView> = {
	title: "Settings/Privacy/LocationPrivacyControls",
	component: LocationPrivacyControlsView,
	parameters: { layout: "padded" },
};

export default meta;

type Story = StoryObj<typeof LocationPrivacyControlsView>;

export const RememberedDevicesLight: Story = {
	args: {
		state: { kind: "ready", consent: SAMPLE_CONSENT },
	},
};

export const BlockedAndAllowAgain: Story = {
	args: {
		state: {
			kind: "ready",
			consent: { ...SAMPLE_CONSENT, setting: "deny", networkApprox: false },
		},
	},
};

export const DarkRememberedDevices: Story = {
	args: {
		state: { kind: "ready", consent: SAMPLE_CONSENT },
		theme: "localOperatorDark",
	} as Story["args"] & { theme: string },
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
