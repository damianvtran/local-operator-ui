import { WorkspaceFrame } from "@shared/components/common/workspace-frame";
import type { ReactNode } from "react";

/**
 * Chat's 40px top header bar stays outside the inset body frame so the
 * conversation transcript, Overview card, and right canvas begin directly at
 * the top edge of `.workspace-frame`. Pending and unavailable views reserve
 * that same 40px row so swapping in the live header never shifts the frame or
 * changes the bounding plane from matte canvas to the shell.
 */
export function ChatWorkspace({
	header,
	children,
}: {
	header?: ReactNode;
	children: ReactNode;
}) {
	return (
		<div data-chat-workspace="" className="flex h-full min-h-0 flex-col">
			{header ?? <div data-workspace-header="" aria-hidden="true" />}
			<WorkspaceFrame variant="chat">{children}</WorkspaceFrame>
		</div>
	);
}
