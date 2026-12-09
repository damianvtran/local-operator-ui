import {
	createContext,
	useCallback,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { BridgeFilePreviewRequest } from "./bridge-file-preview";

export type BridgeAttachmentCanvasSelection = BridgeFilePreviewRequest & {
	scope: string;
	owner: string;
	trigger: HTMLButtonElement;
};

type CanvasControls = {
	scope: string | null;
	selection: BridgeAttachmentCanvasSelection | null;
	show: (next: BridgeAttachmentCanvasSelection) => void;
	discard: (owner: string) => void;
};

// Message rows need the scoped selection, not the Canvas renderer or editor.
export const BridgeAttachmentCanvasContext =
	createContext<CanvasControls | null>(null);

export function bridgePreviewScope(
	accountId: string | null | undefined,
	tenantId: string | null | undefined,
	conversationId: string | null | undefined,
): string | null {
	return accountId && tenantId && conversationId
		? JSON.stringify([accountId, tenantId, conversationId])
		: null;
}

/** One host for timeline and thread. A row can open only in the scoped page
 * it was rendered under, and retracts its own selection on invalidation. */
export function useBridgeAttachmentCanvas(scope: string | null) {
	const [stored, setSelection] =
		useState<BridgeAttachmentCanvasSelection | null>(null);
	const selection = stored?.scope === scope ? stored : null;
	const restore = useRef<HTMLButtonElement | null>(null);
	const show = useCallback(
		(next: BridgeAttachmentCanvasSelection) => {
			if (next.scope === scope) setSelection(next);
		},
		[scope],
	);
	const discard = useCallback((owner: string) => {
		setSelection((previous) => (previous?.owner === owner ? null : previous));
	}, []);
	const close = () => {
		restore.current = selection?.trigger ?? null;
		setSelection(null);
	};
	useLayoutEffect(() => {
		if (selection) return;
		if (stored) setSelection(null);
		// A contained overlay hides its originating row until this commit.
		const button = restore.current;
		restore.current = null;
		if (button?.isConnected) button.focus({ preventScroll: true });
	}, [selection, stored]);
	const controls = useMemo(
		() => ({ scope, selection, show, discard }),
		[scope, selection, show, discard],
	);
	return { controls, close };
}
