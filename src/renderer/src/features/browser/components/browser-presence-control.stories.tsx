import type { Meta, StoryObj } from "@storybook/react";
import type { PresenceFold, TabPresenceView } from "../model/presence-control";
import { BrowserPresenceControl } from "./browser-presence-control";

/**
 * The address row's agent presence control: the four host states at each width
 * it is laid out for (DESIGN-RULINGS 5.3, 5.4). The fourth width, a row under
 * 300px, has no story here because the control is not rendered there at all: it
 * is one item in the page menu.
 *
 * What to check: the group is the same width in every state of one row (the
 * address field must not move), the button is 28px tall in the 37px row, and
 * nothing animates.
 */

const STATES: { name: string; presence: TabPresenceView }[] = [
	{ name: "working", presence: { activity: "acting", control: "agent" } },
	{ name: "waiting", presence: { activity: "waiting", control: "agent" } },
	{ name: "idle", presence: { activity: "idle", control: "agent" } },
	{ name: "user control", presence: { activity: "idle", control: "user" } },
];

const WIDTHS: { fold: Exclude<PresenceFold, "menu">; rowPx: number }[] = [
	{ fold: "full", rowPx: 900 },
	{ fold: "button", rowPx: 560 },
	{ fold: "icon", rowPx: 360 },
];

const accept = (): Promise<boolean> => Promise.resolve(true);

const meta: Meta<typeof BrowserPresenceControl> = {
	title: "Browser/PresenceControl",
	component: BrowserPresenceControl,
	parameters: { layout: "padded" },
};
export default meta;

type Story = StoryObj<typeof BrowserPresenceControl>;

/** One address-row-shaped strip: a stand-in field that takes the slack, then
 * the control, so a width change in the control would visibly move the field. */
const Row = ({
	rowPx,
	fold,
	presence,
}: {
	rowPx: number;
	fold: Exclude<PresenceFold, "menu">;
	presence: TabPresenceView;
}) => (
	<div
		className="flex h-(--browser-address-row-h,37px) items-center gap-2 bg-elevated px-2"
		style={{ width: rowPx }}
	>
		<div className="h-7 min-w-0 flex-1 rounded-sm bg-sunken" />
		<BrowserPresenceControl
			presence={presence}
			fold={fold}
			onTakeOver={accept}
			onResume={accept}
		/>
	</div>
);

export const EveryStateAtEveryWidth: Story = {
	render: () => (
		<div className="flex flex-col gap-6">
			{WIDTHS.map(({ fold, rowPx }) => (
				<div key={fold} className="flex flex-col gap-1">
					{STATES.map(({ name, presence }) => (
						<Row key={name} rowPx={rowPx} fold={fold} presence={presence} />
					))}
				</div>
			))}
		</div>
	),
};

export const Working: Story = {
	args: {
		presence: { activity: "acting", control: "agent" },
		fold: "full",
		onTakeOver: accept,
		onResume: accept,
	},
};

export const UserControl: Story = {
	args: {
		presence: { activity: "idle", control: "user" },
		fold: "full",
		onTakeOver: accept,
		onResume: accept,
	},
};
