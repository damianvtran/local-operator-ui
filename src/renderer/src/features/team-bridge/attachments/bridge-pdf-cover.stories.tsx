import type { Meta, StoryObj } from "@storybook/react";
import { expect, userEvent, waitFor, within } from "@storybook/test";
import { useLayoutEffect } from "react";
import type { TeamBridgeMessage } from "../../../../../shared/team-bridge-contract";
import { TeamBridgeMessageAttachments } from "../team-bridge-attachments";
import { toBridgeFileDescriptor } from "./attachment-model";
import { AuditAttachmentGroup } from "./audit-attachment-group";
import { pdfCoverFixture } from "./bridge-pdf-cover.fixture";

// Only the preload relay is synthetic. The story runs the actual scoped card,
// Vite worker, PDF parser, bitmap transfer and canvas display.
const OWNER = "acct_synthetic_pdf";
const TENANT = "org_synthetic_pdf";
const ROOM = "bcv_synthetic_pdf";
const MESSAGE = "bmsg_synthetic_pdf";
const ATTACHMENT = "batt_synthetic_pdf";
const SAVE_LABEL = /save/i;
const bytes = pdfCoverFixture();
const file = {
	id: ATTACHMENT,
	class: "pdf",
	size: bytes.byteLength,
	display_name: "Synthetic two-page cover.pdf",
	state: "bound",
};
const message: TeamBridgeMessage = {
	id: MESSAGE,
	conversation_id: ROOM,
	seq: 1,
	sender: {
		account_id: OWNER,
		kind: "human",
		display_label: "Synthetic sender",
	},
	body: "",
	origin: "human",
	created_at: "2026-12-09T00:00:00Z",
	files: [file],
};

type Mode = "member" | "owner" | "rejected";
function Fixture({ mode }: { mode: Mode }) {
	useLayoutEffect(() => {
		const previous = window.api;
		window.api = {
			...previous,
			desktop: {
				...previous?.desktop,
				media: async (request) => {
					if (
						mode === "rejected" ||
						request.op !==
							(mode === "owner"
								? "team_bridge.owner_audit.attachment"
								: "team_bridge.attachment") ||
						request.mode !== "file" ||
						request.tenantId !== TENANT ||
						request.expectedAccountId !== OWNER ||
						request.conversationId !== ROOM ||
						request.messageId !== MESSAGE ||
						request.attachmentId !== ATTACHMENT
					)
						return { status: 404, kind: "error", detail: "Synthetic refusal" };
					return {
						status: 200,
						kind: "bytes",
						mimeType: "application/octet-stream",
						data: bytes,
					};
				},
			},
		} as typeof window.api;
		return () => {
			window.api = previous;
		};
	}, [mode]);
	return (
		<div className="bg-canvas p-3 text-ink">
			<p className="mb-2 text-meta text-ink-muted">
				Synthetic Team Bridge PDF fixture ({mode})
			</p>
			{mode === "owner" ? (
				<AuditAttachmentGroup
					attachments={[]}
					count={0}
					compact
					files={[toBridgeFileDescriptor(file)]}
					scope={{
						accountId: OWNER,
						tenantId: TENANT,
						conversationId: ROOM,
						messageId: MESSAGE,
					}}
				/>
			) : (
				<TeamBridgeMessageAttachments
					message={message}
					accountId={OWNER}
					tenantId={TENANT}
				/>
			)}
		</div>
	);
}

const meta = {
	title: "Team Bridge/Attachments/PDF covers",
	component: Fixture,
} satisfies Meta<typeof Fixture>;
export default meta;
type Story = StoryObj<typeof meta>;

async function proveCover(root: HTMLElement, mode: Mode) {
	const target = document.documentElement;
	target.dataset.capturePending = "1";
	target.removeAttribute("data-capture-failed");
	target.removeAttribute("data-capture-pdf-cover");
	try {
		if (mode === "owner") {
			await expect(root.querySelector("canvas")).toBeNull();
			await userEvent.click(
				within(root).getByRole("button", { name: "Preview" }),
			);
		}
		const state = mode === "rejected" ? "unavailable" : "ready";
		await waitFor(
			() =>
				expect(
					root.querySelector(`[data-bridge-pdf-cover="${state}"]`),
				).not.toBeNull(),
			{ timeout: 12_000 },
		);
		await expect(root.querySelector("iframe, object, embed, a")).toBeNull();
		if (state === "ready") {
			const canvas = root.querySelector("canvas");
			await expect([canvas?.width, canvas?.height]).toEqual([300, 400]);
			const pixel = canvas?.getContext("2d")?.getImageData(150, 200, 1, 1).data;
			await expect(Array.from(pixel ?? [])).toEqual([0, 0, 255, 255]);
		}
		await expect(
			within(root).getByRole("button", { name: SAVE_LABEL }),
		).toBeEnabled();
		target.dataset.capturePdfCover = state;
	} catch (error) {
		target.dataset.captureFailed = `pdf-cover-fixture-${mode}`;
		throw error;
	} finally {
		target.removeAttribute("data-capture-pending");
	}
}

export const Member: Story = {
	args: { mode: "member" },
	play: ({ canvasElement }) => proveCover(canvasElement, "member"),
};
export const Owner: Story = {
	args: { mode: "owner" },
	play: ({ canvasElement }) => proveCover(canvasElement, "owner"),
};
export const Rejected: Story = {
	args: { mode: "rejected" },
	play: ({ canvasElement }) => proveCover(canvasElement, "rejected"),
};
