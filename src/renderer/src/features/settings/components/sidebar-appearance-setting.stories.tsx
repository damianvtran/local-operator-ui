import {
	DEFAULT_SIDEBAR_APPEARANCE,
	type SidebarAppearance,
} from "@features/chat/sidebar-appearance";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import type { Meta, StoryObj } from "@storybook/react";
import { Contrast } from "lucide-react";
import { useLayoutEffect } from "react";
import { SettingsSection } from "./settings-section";
import { SidebarAppearanceSettingsFor } from "./sidebar-appearance-setting";

/**
 * Settings > Appearance > Sidebar: the four rows and the preview that follows
 * them, bound to the REAL preferences store, inside the shipped `SettingsSection`
 * so the rows' width and the segmented controls' place are the page's own. Tag is
 * offered here (a story has no backend to ask).
 */
const Frame = ({ startAt }: { startAt?: Partial<SidebarAppearance> }) => {
	const setAppearance = useUiPreferencesStore(
		(state) => state.setSidebarAppearance,
	);
	// The store persists, so a frame states its values instead of inheriting them.
	useLayoutEffect(() => {
		setAppearance({ ...DEFAULT_SIDEBAR_APPEARANCE, ...startAt });
	}, [setAppearance, startAt]);
	return (
		<div className="mx-auto flex w-full max-w-4xl flex-col gap-8 p-6">
			<SettingsSection
				title="Appearance"
				icon={Contrast}
				description="Customize the look and feel of Local Operator"
				dataTourTag="settings-appearance-section"
			>
				<SidebarAppearanceSettingsFor tagsAvailable={true} />
			</SettingsSection>
		</div>
	);
};

const meta = {
	title: "Settings/Sidebar appearance",
	parameters: { layout: "fullscreen" },
	render: () => <Frame />,
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** Every setting at its default: the preview draws today's sidebar. */
export const Default: Story = {};

/** Compact rows, no time, a picture on every agent chat. */
export const Customised: Story = {
	render: () => (
		<Frame
			startAt={{ density: "compact", timeOnRows: false, agentPictures: true }}
		/>
	),
};

/** Colour, tag dots, clear tag headings and foldable headings, grouped by tag. */
export const ColourAndHeadings: Story = {
	render: () => (
		<Frame
			startAt={{
				colourful: true,
				rowDots: "unread-tag",
				tagHeadings: "clear",
				foldHeadings: true,
			}}
		/>
	),
};

/** A row of icons, with a dot for what needs you and nothing for what only informs. */
export const IconsAndDots: Story = {
	render: () => <Frame startAt={{ navStyle: "icons", badgeStyle: "off" }} />,
};

/** Pinned as one flat list in the user's own order, with no tag groups. */
export const PinnedOneList: Story = {
	render: () => <Frame startAt={{ pinnedChats: "list" }} />,
};

/** Pinned always split by tag, even where the time sections are not. */
export const PinnedByTag: Story = {
	render: () => <Frame startAt={{ pinnedChats: "tag" }} />,
};
