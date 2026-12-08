import { t } from "@shared/i18n";
import type { Meta, StoryObj } from "@storybook/react";
import { expect, userEvent, waitFor, within } from "@storybook/test";
import type { FC } from "react";
import type { TeamBridgeMessage } from "../../../../shared/team-bridge-contract";
import {
	type TeamBridgeMessageEditContext,
	TeamBridgeMessageList,
} from "./team-bridge-message-list";

/*
 * Team Bridge human message edit, drawn inside the real message list so the
 * toolbar's Edit button, the inline editor and the "(edited)" label are judged
 * against the rows they sit in. Ships dark: in the app these states appear only
 * when the daemon advertises `team_bridge_message_edit` AND the hub's
 * `status.message_edit` block reads as on. Switch the toolbar theme to check
 * light and dark.
 *
 * WHAT IS MOCKED: `save` is a story stub (resolves, or refuses with a 409
 * `edit_conflict`); no hub or runtime is involved.
 */
const self = "acct_me";
const NOW = Date.parse("2026-12-08T12:00:00Z");
const WINDOW = 86400;

const row = (over: Partial<TeamBridgeMessage>): TeamBridgeMessage => ({
	id: "bcmsg_edit_own",
	conversation_id: "bcv_edit01",
	seq: 1,
	sender: { account_id: self, kind: "human", display_label: "Ada Park" },
	body: "The launch checklist is in the shared drive, under Q4/launch.",
	origin: "human",
	created_at: "2026-12-08T11:40:00Z",
	...over,
});

const messages: TeamBridgeMessage[] = [
	row({
		id: "bcmsg_edit_peer",
		seq: 1,
		sender: { account_id: "acct_peer", kind: "human", display_label: "Bea" },
		body: "Where did the launch checklist end up?",
		created_at: "2026-12-08T11:38:00Z",
	}),
	row({ id: "bcmsg_edit_own", seq: 2 }),
	row({
		id: "bcmsg_edit_cont",
		seq: 3,
		body: "Ping me if the link does not open.",
		created_at: "2026-12-08T11:40:30Z",
		edited: true,
		edited_at: "2026-12-08T11:45:00Z",
		revision: 2,
		latest_revision: 2,
	}),
	row({
		id: "bcmsg_edit_agent",
		seq: 4,
		sender: { account_id: self, kind: "agent", display_label: "Aida" },
		origin: "agent",
		body: "I added the checklist link to the channel topic.",
		created_at: "2026-12-08T11:41:00Z",
	}),
];

const editContext = (
	over: Partial<TeamBridgeMessageEditContext> = {},
): TeamBridgeMessageEditContext => ({
	windowSeconds: WINDOW,
	now: () => NOW,
	save: async () => {},
	...over,
});

const Thread: FC<{
	editing?: string;
	forceToolbar?: boolean;
	save?: TeamBridgeMessageEditContext["save"];
	list?: TeamBridgeMessage[];
}> = ({ editing, forceToolbar = false, save, list = messages }) => (
	<div
		className="flex flex-col bg-surface pt-10 text-ink"
		style={{ width: 760 }}
	>
		<TeamBridgeMessageList
			messages={list}
			labelFor={(sender) => sender.display_label}
			tenantId="tnt_story"
			accountId={self}
			forceToolbar={forceToolbar}
			editContext={editContext({
				initialEditingId: editing,
				...(save ? { save } : {}),
			})}
		/>
	</div>
);

const meta = {
	title: "Team Bridge/Message edit",
	component: Thread,
	parameters: { layout: "centered" },
} satisfies Meta<typeof Thread>;
export default meta;
type Story = StoryObj<typeof meta>;

/* Toolbars forced open: only the reader's own human row carries Edit; Bea's
   row and the reader's agent's row do not. The continuation shows "(edited)". */
export const EditAction: Story = { args: { forceToolbar: true } };

/* The inline editor in place of the body: Save disarmed until the text changes,
   and the no-new-notifications hint. */
export const Editing: Story = { args: { editing: "bcmsg_edit_own" } };

/* The edited label after the clock on a header row, with its tooltip. */
export const EditedLabel: Story = {
	args: {
		list: [
			row({
				edited: true,
				edited_at: "2026-12-08T11:52:00Z",
				revision: 3,
				latest_revision: 3,
			}),
		],
	},
};

/* A 409 conflict: the draft stays in the field and the editor says why. */
export const ConflictKeepsDraft: Story = {
	args: {
		editing: "bcmsg_edit_own",
		save: async () => {
			throw Object.assign(new Error("edit_conflict"), {
				status: 409,
				code: "edit_conflict",
			});
		},
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const field = await canvas.findByRole("textbox");
		await userEvent.type(field, " See row 4.");
		await userEvent.keyboard("{Enter}");
		await waitFor(() =>
			expect(canvas.getByRole("alert")).toHaveTextContent(
				t("ui.teamBridge.messageEdit.error.conflict"),
			),
		);
		await expect(field).toHaveValue(
			"The launch checklist is in the shared drive, under Q4/launch. See row 4.",
		);
	},
};
