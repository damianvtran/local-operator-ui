import {
	DEFAULT_FONT_FAMILY,
	type FontFamilyId,
	applyFontFamilyToDocument,
	sanitizeFontFamily,
} from "@shared/themes/font-family";
import type { Meta, StoryObj } from "@storybook/react";
import { Contrast } from "lucide-react";
import { useEffect, useState } from "react";
import { FontFamilySetting } from "./font-family-setting";
import { SettingsSection } from "./settings-section";

/**
 * Settings > Appearance > Font, rendered inside the shipped `SettingsSection`
 * so the 3-column container grid, card specimens, and live `--font-sans`
 * updates match the real Appearance panel.
 */
const Frame = ({
	startAt,
	widthClass = "max-w-4xl",
}: { startAt?: FontFamilyId; widthClass?: string }) => {
	const [fontFamily, setFontFamily] = useState<FontFamilyId>(() =>
		sanitizeFontFamily(startAt ?? DEFAULT_FONT_FAMILY),
	);

	useEffect(() => {
		applyFontFamilyToDocument(fontFamily);
		return () => {
			applyFontFamilyToDocument(DEFAULT_FONT_FAMILY);
		};
	}, [fontFamily]);

	return (
		<div className={`mx-auto flex w-full ${widthClass} flex-col gap-8 p-6`}>
			<SettingsSection
				title="Appearance"
				icon={Contrast}
				description="Customize the look and feel of Local Operator"
				dataTourTag="settings-appearance-section"
			>
				<div className="flex flex-col gap-4">
					<FontFamilySetting
						searchRow="appearance.font-family"
						value={fontFamily}
						onChange={setFontFamily}
					/>
				</div>
			</SettingsSection>
		</div>
	);
};

const meta = {
	title: "Settings/Font",
	parameters: { layout: "fullscreen" },
	render: () => <Frame />,
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** Default System font: Reset link is hidden and System card is active. */
export const Default: Story = {};

/** Non-default sans selection (Inter) with Reset action visible. */
export const InterSelected: Story = {
	render: () => <Frame startAt="inter" />,
};

/** Dedicated reading serif (Literata) with Reset action visible. */
export const LiterataSelected: Story = {
	render: () => <Frame startAt="literata" />,
};

/** High-legibility sans (Atkinson Hyperlegible Next) in a narrower column. */
export const NarrowColumn: Story = {
	render: () => (
		<Frame startAt="atkinson-hyperlegible-next" widthClass="max-w-md" />
	),
};
