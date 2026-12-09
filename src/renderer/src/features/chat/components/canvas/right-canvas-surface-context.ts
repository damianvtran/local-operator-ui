import { createContext, useContext } from "react";

export type RightCanvasSurfaceState = {
	/** True when mounted inside `<RightCanvas>` (docked or narrow overlay). */
	inRightCanvas: boolean;
	/**
	 * True when window-glass plane attributes (`data-glass-plane="clear"` /
	 * `"band"` / `"band-backdrop"`) should be emitted. Always `false` in narrow
	 * floating overlay sheets so the solid `bg-elevated` sheet never turns
	 * translucent or drops to `bg-canvas`.
	 */
	glassSurface: boolean;
	/** True when hosted inside a narrow floating overlay Right Canvas sheet. */
	isOverlay: boolean;
};

export const DEFAULT_RIGHT_CANVAS_SURFACE: RightCanvasSurfaceState = {
	inRightCanvas: false,
	glassSurface: true,
	isOverlay: false,
};

export const RightCanvasSurfaceContext = createContext<RightCanvasSurfaceState>(
	DEFAULT_RIGHT_CANVAS_SURFACE,
);

export function useRightCanvasSurface(): RightCanvasSurfaceState {
	return useContext(RightCanvasSurfaceContext);
}
