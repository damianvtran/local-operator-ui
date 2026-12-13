import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import {
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { useCanvasStore } from "@shared/store/canvas-store";
import { showErrorToast } from "@shared/utils/toast-manager";
import { useQuery } from "@tanstack/react-query";
import { MessageSquarePlus, MessagesSquare } from "lucide-react";
import {
	listSideConversations,
	startSideConversation,
} from "../../side-conversations";

// Mounted inside the existing + popover, not the tab strip itself: enumerate
// durable branches only on demand, including after closing the last side tab.
export function SideConversationMenu({ rootId }: { rootId: string }) {
	const capabilities = useDesktopCapabilities();
	const enabled = desktopFeatureEnabled(
		capabilities.data,
		"side_conversations",
	);
	const history = useQuery({
		queryKey: ["desktop", "side-conversations", rootId],
		queryFn: () => listSideConversations(rootId),
		enabled,
		staleTime: 0,
	});
	if (!enabled) return null;
	return (
		<>
			<DropdownMenuSeparator />
			<DropdownMenuItem
				data-right-canvas-launcher="side"
				onSelect={() => {
					void startSideConversation(rootId, rootId).catch(() =>
						showErrorToast(t("ui.canvas.side.open_failed")),
					);
				}}
			>
				<MessageSquarePlus aria-hidden="true" />
				{t("ui.canvas.side.new")}
			</DropdownMenuItem>
			{history.isError && (
				<DropdownMenuLabel>
					{t("ui.canvas.side.history_failed")}
				</DropdownMenuLabel>
			)}
			{Boolean(history.data?.length) && (
				<DropdownMenuLabel>{t("ui.canvas.side.history")}</DropdownMenuLabel>
			)}
			{history.data?.map((tab) => (
				<DropdownMenuItem
					key={tab.id}
					onSelect={() => useCanvasStore.getState().openCanvasTab(rootId, tab)}
				>
					<MessagesSquare aria-hidden="true" />
					<span
						dir="auto"
						className={cn("max-w-56 truncate", USER_CONTENT_CLASS)}
					>
						{tab.title || t("ui.canvas.side.title")}
					</span>
					<bdi className="ms-auto text-ink-dim text-meta">
						{tab.sessionId.slice(0, 6)}
					</bdi>
				</DropdownMenuItem>
			))}
		</>
	);
}
