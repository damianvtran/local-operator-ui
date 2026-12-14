import {
	DEFAULT_FONT_SCALE,
	applyFontScaleToDocument,
	sanitizeFontScale,
} from "@shared/themes/font-scale";
import type { Meta, StoryObj } from "@storybook/react";
import { Contrast } from "lucide-react";
import { useEffect, useState } from "react";
import { FontSizeSetting } from "./font-size-setting";
import { SettingsSection } from "./settings-section";

/**
 * Settings > Appearance > Font size, rendered inside the shipped
 * `SettingsSection` so slider width, label alignment, and live document scale
 * match the real Appearance panel.
 */
const Frame = ({ startAt }: { startAt?: number }) => {
	const [scale, setScale] = useState(() =>
		sanitizeFontScale(startAt ?? DEFAULT_FONT_SCALE),
	);

	useEffect(() => {
		applyFontScaleToDocument(scale);
		return () => {
			applyFontScaleToDocument(DEFAULT_FONT_SCALE);
		};
	}, [scale]);

	return (
		<div className="mx-auto flex w-full max-w-4xl flex-col gap-8 p-6">
			<SettingsSection
				title="Appearance"
				icon={Contrast}
				description="Customize the look and feel of Local Operator"
				dataTourTag="settings-appearance-section"
			>
				<div className="flex flex-col gap-4">
					<FontSizeSetting
						searchRow="appearance.font-size"
						value={scale}
						onChange={setScale}
					/>
				</div>
			</SettingsSection>
		</div>
	);
};

const meta = {
	title: "Settings/Font size",
	parameters: { layout: "fullscreen" },
	render: () => <Frame />,
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** Default 100% scale: readout shows "100% (default)" and Reset is hidden. */
export const Default: Story = {};

/** Minimum 85% scale: compact density with Reset action visible. */
export const Compact: Story = {
	render: () => <Frame startAt={0.85} />,
};

/** Scaled up to 125% to preview lifted typography and Reset affordance. */
export const Large: Story = {
	render: () => <Frame startAt={1.25} />,
};
