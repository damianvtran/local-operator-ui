import { WorkspaceFrame } from "@shared/components/common/workspace-frame";
import { cn } from "@shared/lib/utils";
import type { ReactNode, Ref } from "react";

/**
 * Browser body inside the shared workspace inset (`isRoutePage = true`) or the
 * embedded Side Canvas (`isRoutePage = false`).
 *
 * On `/browser`, `<WorkspaceFrame variant="browser">` encloses the URL bar,
 * transient in-flow bands (`header`), and the native `WebContentsView` host
 * (`dockRow`) so the 10px top rounded corners wrap the URL bar seamlessly while
 * only the 40px pill tab strip sits outside in the shell bar.
 *
 * Native `WebContentsView` corner clearance (`0.3r`, `Math.SQRT2 * (1 - 0.3) < 1`)
 * is applied directly on `[data-browser-viewport-inset]` (`padding-inline` +
 * `padding-block-end` on `/browser`; `padding-inline-end` + `padding-block-end`
 * in Side Canvas) because the 40px URL bar already clears the top 10px corners.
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
					: "bg-transparent [padding-block-end:calc(var(--workspace-frame-radius,10px)*0.3)] [padding-inline-end:calc(var(--workspace-frame-radius,10px)*0.3)]",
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
