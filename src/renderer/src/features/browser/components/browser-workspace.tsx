import { WorkspaceFrame } from "@shared/components/common/workspace-frame";
import { cn } from "@shared/lib/utils";
import type { ReactNode, Ref } from "react";

/**
 * Browser body inside the shared workspace inset (`isRoutePage = true`) or the
 * embedded Side Canvas (`isRoutePage = false`).
 *
 * On `/browser`, `[data-browser-route-chrome]` owns the outer `bg-surface` tab
 * strip, URL bar, and transient strips while `<WorkspaceFrame variant="browser">`
 * wraps only the viewport row (`dockRow`), so the 10px rounded frame clips
 * directly around the live webpage.
 *
 * Native `WebContentsView` corners are clipped directly via Electron's
 * `WebContentsView.setBorderRadius` (matching `--workspace-frame-radius`), so
 * neither `/browser` nor Side Canvas (docked or narrow overlay) needs the old
 * `0.3r` DOM padding moat around the webpage. Because `setBorderRadius` applies
 * one scalar radius to all four corners on Side Canvas too, `[data-tour-tag="browser-content"]`
 * mirrors `rounded-(--workspace-frame-radius)` + `overflow-clip` so the live
 * composite and own-state DOM pages never pop corners when overlays open/close.
 */
export function BrowserWorkspaceBody({
	isRoutePage,
	dockRowRef,
	header,
	insetGround = "canvas",
	glassSurface = true,
	children,
}: {
	isRoutePage: boolean;
	dockRowRef?: Ref<HTMLDivElement>;
	header?: ReactNode;
	insetGround?: "canvas" | "elevated";
	glassSurface?: boolean;
	children: ReactNode;
}) {
	const dockRow = (
		<div
			data-browser-viewport-inset={isRoutePage ? "route" : "canvas"}
			data-glass-region={glassSurface ? "pane-leaf" : undefined}
			data-glass-plane={!isRoutePage && glassSurface ? "clear" : undefined}
			className={cn(
				"flex min-h-0 grow",
				isRoutePage
					? insetGround === "elevated"
						? "bg-elevated"
						: "bg-canvas"
					: "bg-transparent",
			)}
			ref={dockRowRef}
		>
			{children}
		</div>
	);
	return isRoutePage ? (
		<WorkspaceFrame variant="browser">
			{header}
			{dockRow}
		</WorkspaceFrame>
	) : (
		<>
			{header}
			{dockRow}
		</>
	);
}

export function BrowserRoutePending({ children }: { children: ReactNode }) {
	return (
		<div className="panel-flush flex min-h-0 flex-1 flex-col">
			<div
				aria-hidden="true"
				data-browser-route-pending-chrome=""
				className="shrink-0 bg-surface"
			/>
			<WorkspaceFrame variant="browser">{children}</WorkspaceFrame>
		</div>
	);
}
