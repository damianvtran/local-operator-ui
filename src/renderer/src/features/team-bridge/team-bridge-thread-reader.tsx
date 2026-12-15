import { PanelEdge } from "@shared/components/common/panel-edge";
import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { composeRefs } from "@shared/lib/compose-refs";
import { cn } from "@shared/lib/utils";
import { X } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useMemo, useRef } from "react";
import { manageThreadFocus } from "./team-bridge-thread-focus";

/** Inside the `bridge` container, dock beside the transcript only when both
 * columns have room. On narrow layouts the reader takes over that region. */
export function TeamBridgeThreadDock({
	children,
	inlineRail = false,
	className,
}: { children: ReactNode; inlineRail?: boolean; className?: string }) {
	return (
		<div
			className={cn(
				"absolute inset-y-0 end-0 z-20 min-w-0 @min-[1024px]/bridge:static @min-[1024px]/bridge:w-[min(26rem,45%)] @min-[1024px]/bridge:min-w-72 @min-[1024px]/bridge:shrink-0",
				inlineRail ? "start-72" : "start-0",
				className,
			)}
		>
			{children}
		</div>
	);
}

/** Shared reading chrome only. Audit supplies its own authorized content and
 * never mounts the member thread's queries, actions, or composer. */
export function TeamBridgeThreadReader({
	children,
	onClose,
	paneRef,
	restoreFocusTo,
}: {
	children: ReactNode;
	onClose: () => void;
	paneRef?: Ref<HTMLElement>;
	restoreFocusTo?: () => HTMLElement | null;
}) {
	useI18nLocale();
	const pane = useRef<HTMLElement>(null);
	const combinedRef = useMemo(() => composeRefs(pane, paneRef), [paneRef]);
	const close = useRef(onClose);
	close.current = onClose;
	useEffect(() => {
		if (pane.current)
			return manageThreadFocus(
				pane.current,
				() => close.current(),
				restoreFocusTo,
			);
	}, [restoreFocusTo]);
	return (
		<aside
			data-glass-region="page-sidebar"
			ref={combinedRef}
			aria-label={t("ui.teamBridge.replies.title")}
			/* A surface beside the canvas, not a floating card. Compact rows hover
			 * up to elevated; the variables keep thread-row avatar rings in step. */
			className="panel-top-pad relative flex h-full min-h-0 w-full min-w-0 shrink-0 flex-col bg-surface [--thread-row-host:var(--color-surface)] [--thread-row-message-hover:var(--color-elevated)]"
		>
			<PanelEdge side="start" />
			<header className="flex h-12 shrink-0 items-center justify-between px-4">
				<h2 className="font-semibold text-heading text-ink">
					{t("ui.teamBridge.replies.title")}
				</h2>
				<Button
					data-thread-close
					size="icon-sm"
					variant="ghost"
					onClick={onClose}
					aria-label={t("ui.teamBridge.replies.close")}
				>
					<X size={16} aria-hidden="true" />
				</Button>
			</header>
			{children}
		</aside>
	);
}
