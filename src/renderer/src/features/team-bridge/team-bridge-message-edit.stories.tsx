import { t } from "@shared/i18n";
import type { Meta, StoryObj } from "@storybook/react";
import { expect, userEvent, waitFor, within } from "@storybook/test";
import { type FC, useState } from "react";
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
 * WHAT IS MOCKED: `save` is a story stub (resolves, never settles, or refuses
 * with a hub code); no hub or runtime is involved. The conflict story stands
 * in for the owner's re-read by swapping in revision 2 when it refuses.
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
	/** React and Reply beside Edit, as a writable channel's rows carry them. */
	allActions?: boolean;
}> = ({
	editing,
	forceToolbar = false,
	save,
	list = messages,
	allActions = false,
}) => (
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
			reactionContext={
				allActions ? { accountId: self, tenantId: "tnt_story" } : undefined
			}
			onReply={allActions ? () => {} : undefined}
			editContext={editContext({
				initialEditingId: editing,
				...(save ? { save } : {}),
			})}
		/>
	</div>
);

const refuse =
	(code: string, status = 409) =>
	async () => {
		throw Object.assign(new Error(code), { status, code });
	};

/* Types a correction and presses Enter, as a person saving would. */
const typeAndSave = async (canvasElement: HTMLElement) => {
	const canvas = within(canvasElement);
	const field = await canvas.findByRole("textbox");
	await userEvent.type(field, " See row 4.");
	await userEvent.keyboard("{Enter}");
	return { canvas, field };
};

/* The owner's re-read after a 409, in miniature: the refusal swaps in the
   revision another window saved, as the page's history reload would. */
const ConflictFixture: FC = () => {
	const [list, setList] = useState(messages);
	return (
		<Thread
			editing="bcmsg_edit_own"
			list={list}
			save={async () => {
				setList((rows) =>
					rows.map((message) =>
						message.id === "bcmsg_edit_own"
							? {
									...message,
									body: "The launch checklist moved to the Launch wiki, page 3.",
									revision: 2,
									latest_revision: 2,
									edited: true,
									edited_at: "2026-12-08T11:58:00Z",
								}
							: message,
					),
				);
				throw Object.assign(new Error("edit_conflict"), {
					status: 409,
					code: "edit_conflict",
				});
			}}
		/>
	);
};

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

/* A 409 conflict: the draft stays in the field, the editor says why, and the
   newer revision is quoted under the alert as the latest version. */
export const ConflictKeepsDraft: Story = {
	render: () => <ConflictFixture />,
	play: async ({ canvasElement }) => {
		const { canvas, field } = await typeAndSave(canvasElement);
		await waitFor(() =>
			expect(canvas.getByRole("alert")).toHaveTextContent(
				t("ui.teamBridge.messageEdit.error.conflict"),
			),
		);
		await waitFor(() =>
			expect(
				canvas.getByText(
					"The launch checklist moved to the Launch wiki, page 3.",
				),
			).toBeInTheDocument(),
		);
		await expect(field).toHaveValue(
			"The launch checklist is in the shared drive, under Q4/launch. See row 4.",
		);
	},
};

/* `edit_window_closed`: worded, draft kept, Save disarmed until the text
   changes (a retry of the same text cannot succeed). */
export const WindowClosed: Story = {
	args: { editing: "bcmsg_edit_own", save: refuse("edit_window_closed") },
	play: async ({ canvasElement }) => {
		const { canvas } = await typeAndSave(canvasElement);
		await waitFor(() =>
			expect(canvas.getByRole("alert")).toHaveTextContent(
				t("ui.teamBridge.messageEdit.error.window_closed"),
			),
		);
		await expect(
			canvas.getByRole("button", { name: t("ui.teamBridge.messageEdit.save") }),
		).toBeDisabled();
	},
};

/* `edit_not_permitted`: the same disarmed Save, its own sentence. */
export const NotPermitted: Story = {
	args: {
		editing: "bcmsg_edit_own",
		save: refuse("edit_not_permitted", 403),
	},
	play: async ({ canvasElement }) => {
		const { canvas } = await typeAndSave(canvasElement);
		await waitFor(() =>
			expect(canvas.getByRole("alert")).toHaveTextContent(
				t("ui.teamBridge.messageEdit.error.not_permitted"),
			),
		);
		await expect(
			canvas.getByRole("button", { name: t("ui.teamBridge.messageEdit.save") }),
		).toBeDisabled();
	},
};

/* Any other failure may be transient: worded, Save stays armed to retry. */
export const Failed: Story = {
	args: { editing: "bcmsg_edit_own", save: refuse("internal", 500) },
	play: async ({ canvasElement }) => {
		const { canvas } = await typeAndSave(canvasElement);
		await waitFor(() =>
			expect(canvas.getByRole("alert")).toHaveTextContent(
				t("ui.teamBridge.messageEdit.error.failed"),
			),
		);
		await expect(
			canvas.getByRole("button", { name: t("ui.teamBridge.messageEdit.save") }),
		).toBeEnabled();
	},
};

/* A save in flight (the stub never settles): the editor is `aria-busy`, the
   field read-only, and Save reads "Saving…". */
export const Saving: Story = {
	args: {
		editing: "bcmsg_edit_own",
		save: () => new Promise<never>(() => {}),
	},
	play: async ({ canvasElement }) => {
		const { canvas } = await typeAndSave(canvasElement);
		await waitFor(() =>
			expect(
				canvas.getByRole("button", {
					name: t("ui.teamBridge.messageEdit.saving"),
				}),
			).toBeDisabled(),
		);
		await expect(
			canvasElement.querySelector("[data-message-editor]"),
		).toHaveAttribute("aria-busy", "true");
	},
};

/* React, Reply and Edit together on the reader's own row, toolbars forced
   open: Edit sits last, and other people's rows carry React and Reply only. */
export const ToolbarAllActions: Story = {
	args: { forceToolbar: true, allActions: true },
};

/* The editor open above a row whose toolbar is showing (forced here, as on
   hover): Save stays the topmost element at every corner, so the next row's
   overhanging toolbar cannot take its clicks (UX round 1, U4). */
export const EditorClearsNextToolbar: Story = {
	args: { editing: "bcmsg_edit_own", forceToolbar: true },
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		/* Armed first: Chrome's hit test passes over a DISABLED control to its
		   parent, which would read as "covered" for the wrong reason. */
		await userEvent.type(await canvas.findByRole("textbox"), " Thanks!");
		const save = canvas.getByRole("button", {
			name: t("ui.teamBridge.messageEdit.save"),
		});
		await expect(save).toBeEnabled();
		const box = save.getBoundingClientRect();
		/* 5px in from each corner: hit testing follows the button's rounded
		   corners, so a point 1px from the box corner is outside the button. */
		const inset = 5;
		for (const [x, y] of [
			[box.left + inset, box.top + inset],
			[box.right - inset, box.top + inset],
			[box.left + inset, box.bottom - inset],
			[box.right - inset, box.bottom - inset],
		]) {
			const hit = save.ownerDocument.elementFromPoint(x, y);
			// Names what is on top instead, so a failure says what covered Save.
			const top =
				hit && save.contains(hit)
					? "save"
					: (hit?.outerHTML ?? "nothing").slice(0, 160);
			await expect(top).toBe("save");
		}
	},
};

/* A long single paragraph: the field grows with its wrapped lines (up to
   eight, then scrolls) instead of clipping the tail. */
export const LongParagraph: Story = {
	args: {
		editing: "bcmsg_edit_own",
		list: [
			row({
				body: "The launch checklist is in the shared drive, under Q4/launch, next to the vendor list and the planning notes; the deck lives one folder up, and the dates in the planning notes are the ones to trust if anything disagrees, because the calendar invite was sent before the last schedule change and has not been updated since.",
			}),
		],
	},
	play: async ({ canvasElement }) => {
		const field = await within(canvasElement).findByRole("textbox");
		// Nothing hidden: the field's box holds every wrapped line.
		await waitFor(() =>
			expect(field.scrollHeight).toBeLessThanOrEqual(field.clientHeight + 1),
		);
	},
};
