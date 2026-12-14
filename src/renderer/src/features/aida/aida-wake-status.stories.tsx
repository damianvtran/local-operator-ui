import type { Meta, StoryObj } from "@storybook/react";
import type { AidaEmptyRoomPhase } from "./aida-control";
import { AidaWakeStatus, type AidaWakeWorkingLine } from "./aida-wake-status";

type WakePhase = Exclude<AidaEmptyRoomPhase, "none">;

const noop = () => {};

const SAMPLE_WORKING: AidaWakeWorkingLine = {
	activity: { kind: "thinking" },
	phase: "thinking",
	clock: false,
};

function Fixture({
	phase,
	name = "Aida",
	errorDetail,
	withWorkingLine = false,
	dir = "ltr",
	theme: _theme,
	glass: _glass,
}: {
	phase: WakePhase;
	name?: string;
	errorDetail?: string | null;
	withWorkingLine?: boolean;
	dir?: "ltr" | "rtl";
	// Consumed by Storybook's production-theme/glass decorator.
	theme?: "localOperatorDark" | "localOperatorLight";
	glass?: "on" | "off";
}) {
	return (
		<main data-glass-region="canvas-backing">
			<div
				data-glass-region="canvas"
				dir={dir}
				className="flex min-h-screen w-full items-center justify-center bg-canvas p-6"
			>
				<AidaWakeStatus
					phase={phase}
					name={name}
					errorDetail={errorDetail}
					footWorking={withWorkingLine ? SAMPLE_WORKING : null}
					onResume={noop}
					onWake={noop}
					onCheckAgain={noop}
					onOpenProviders={noop}
				/>
			</div>
		</main>
	);
}

const meta = {
	title: "Aida/AidaWakeStatus",
	component: Fixture,
	parameters: { layout: "fullscreen" },
} satisfies Meta<typeof Fixture>;

export default meta;
type Story = StoryObj<typeof meta>;

export const WakingDark: Story = {
	args: { phase: "waking", theme: "localOperatorDark", glass: "on" },
};

export const WakingLight: Story = {
	args: { phase: "waking", theme: "localOperatorLight", glass: "off" },
};

export const ThinkingDark: Story = {
	args: {
		phase: "thinking",
		withWorkingLine: true,
		theme: "localOperatorDark",
		glass: "on",
	},
};

export const ThinkingLight: Story = {
	args: {
		phase: "thinking",
		withWorkingLine: true,
		theme: "localOperatorLight",
		glass: "off",
	},
};

export const PausedDark: Story = {
	args: { phase: "paused", theme: "localOperatorDark", glass: "on" },
};

export const PausedLight: Story = {
	args: { phase: "paused", theme: "localOperatorLight", glass: "off" },
};

export const HeldDark: Story = {
	args: { phase: "held", theme: "localOperatorDark", glass: "on" },
};

export const HeldLight: Story = {
	args: { phase: "held", theme: "localOperatorLight", glass: "off" },
};

export const FailedDark: Story = {
	args: {
		phase: "failed",
		errorDetail: "Provider returned 401 unauthorized — check your API key.",
		theme: "localOperatorDark",
		glass: "on",
	},
};

export const FailedLight: Story = {
	args: {
		phase: "failed",
		errorDetail: "Provider returned 401 unauthorized — check your API key.",
		theme: "localOperatorLight",
		glass: "off",
	},
};

export const StalledDark: Story = {
	args: { phase: "stalled", theme: "localOperatorDark", glass: "on" },
};

export const StalledLight: Story = {
	args: { phase: "stalled", theme: "localOperatorLight", glass: "off" },
};

export const ThinkingRtl: Story = {
	args: {
		phase: "thinking",
		withWorkingLine: true,
		dir: "rtl",
		theme: "localOperatorLight",
		glass: "off",
	},
};

export const FailedRtl: Story = {
	args: {
		phase: "failed",
		errorDetail: "Provider returned 401 unauthorized — check your API key.",
		dir: "rtl",
		theme: "localOperatorDark",
		glass: "on",
	},
};
