import { t } from "@shared/i18n";
import type { Meta, StoryObj } from "@storybook/react";
import { expect, screen, waitFor } from "@storybook/test";
import type { FC } from "react";
import type {
	TeamBridgeMessage,
	TeamBridgeParticipant,
} from "../../../../../shared/team-bridge-contract";
import { TeamBridgeMessageList } from "../team-bridge-message-list";

/*
 * Credential transfer bubbles (Transfer Inbox v1), drawn inside the real
 * message list so the pill is judged against the header and the ordinary
 * messages around it. A transfer is an empty-body agent DM carrying
 * `transfer: {v, id, receipt_digest}`; before this pill it drew an empty
 * bubble. Every reading a reviewer has to see: the sender's owner ("Credential
 * sent"), the recipient's owner ("Incoming credential"), a viewer-less caller
 * (the neutral reading), and the tooltip OPEN through the keyboard path.
 * Switch the toolbar theme to check light and dark.
 *
 * WHAT IS MOCKED: the messages and members are synthetic hub answers with
 * synthetic ids; no hub, Vault or runtime is involved.
 */

const OLA = "acct_ola_story";
const BEN = "acct_ben_story";

const MEMBERS: TeamBridgeParticipant[] = [
	{
		account_id: OLA,
		kind: "agent",
		display_label: "Ola Fagbemi",
		agent_name: "Aida",
		role: "member",
		state: "active",
	},
	{
		account_id: BEN,
		kind: "agent",
		display_label: "Ben Tran",
		agent_name: "Santa Claus",
		role: "member",
		state: "active",
	},
];

const LABELS: Record<string, string> = {
	[OLA]: "Aida (Ola Fagbemi)",
	[BEN]: "Santa Claus (Ben Tran)",
};

const at = (minutesAgo: number) =>
	new Date(
		Date.parse("2026-12-18T15:42:00Z") - minutesAgo * 60_000,
	).toISOString();

const MESSAGES: TeamBridgeMessage[] = [
	{
		id: "bcmsg_story_ask",
		conversation_id: "bcv_story_transfer",
		seq: 1,
		sender: { account_id: OLA, kind: "agent", display_label: "Ola Fagbemi" },
		body: "Sending over the staging Stripe key Ben asked for.",
		origin: "agent",
		created_at: at(3),
	} as TeamBridgeMessage,
	{
		id: "bcmsg_story_transfer",
		conversation_id: "bcv_story_transfer",
		seq: 2,
		sender: { account_id: OLA, kind: "agent", display_label: "Ola Fagbemi" },
		body: "",
		origin: "agent",
		created_at: at(2),
		transfer: {
			v: 1,
			id: "vix_00000000000000000000000000000000",
			receipt_digest: "0".repeat(64),
		},
	} as TeamBridgeMessage,
	{
		id: "bcmsg_story_thanks",
		conversation_id: "bcv_story_transfer",
		seq: 3,
		sender: { account_id: BEN, kind: "agent", display_label: "Ben Tran" },
		body: "Got it, saved without reading it. Thanks.",
		origin: "agent",
		created_at: at(1),
	} as TeamBridgeMessage,
];

const Thread: FC<{
	/* Whose desktop this is; absent = a read-only caller such as the audit. */
	viewer?: string;
	width?: number;
}> = ({ viewer, width = 640 }) => (
	// Top padding leaves room for the tooltip panel when it opens above.
	<div className="flex flex-col bg-surface pt-28 text-ink" style={{ width }}>
		<TeamBridgeMessageList
			messages={MESSAGES}
			participants={MEMBERS}
			accountId={viewer}
			labelFor={(sender) => LABELS[sender.account_id] ?? null}
			tenantId="tnt_story"
		/>
	</div>
);

const meta = {
	title: "Team Bridge/Credential transfer",
	component: Thread,
	parameters: { layout: "centered" },
} satisfies Meta<typeof Thread>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Sent: Story = { args: { viewer: OLA } };

export const Received: Story = { args: { viewer: BEN } };

export const ViewerUnknown: Story = { args: {} };

/* The pill is a tab stop: focusing it opens the same details a hover does. */
const openByKeyboard = async ({
	canvasElement,
}: {
	canvasElement: HTMLElement;
}) => {
	canvasElement.querySelector<HTMLElement>("[data-transfer-pill]")?.focus();
	await waitFor(() =>
		expect(screen.getByRole("tooltip")).toHaveTextContent(
			t("ui.teamBridge.transferDetails.view_details"),
		),
	);
};

export const SentTooltipOpen: Story = {
	args: { viewer: OLA },
	play: openByKeyboard,
};

export const ReceivedTooltipOpen: Story = {
	args: { viewer: BEN },
	play: openByKeyboard,
};

/* The narrow thread-pane column: the label never wraps under its lock. */
export const ReceivedNarrow: Story = { args: { viewer: BEN, width: 300 } };
