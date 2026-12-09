import { pressLandsOnOverlay } from "@features/chat/keyboard-scopes";
import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { FileText, PanelRightClose } from "lucide-react";
import {
	Suspense,
	createContext,
	lazy,
	useCallback,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { TeamBridgeMarkdown } from "../team-bridge-markdown";
import { FileNameLabel } from "./bridge-attachment-group";
import {
	BridgeFilePreviewFeedback,
	type BridgeFilePreviewRequest,
	useBridgeFilePreview,
} from "./bridge-file-preview";

const ReadOnlyCanvasText = lazy(() =>
	import("@features/chat/components/canvas/read-only-canvas-text").then(
		(module) => ({ default: module.ReadOnlyCanvasText }),
	),
);

type TextSelection = BridgeFilePreviewRequest & {
	scope: string;
	owner: string;
	trigger: HTMLButtonElement;
};

type CanvasControls = {
	scope: string | null;
	selection: TextSelection | null;
	show: (next: TextSelection) => void;
	discard: (owner: string) => void;
};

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
	const [stored, setSelection] = useState<TextSelection | null>(null);
	const selection = stored?.scope === scope ? stored : null;
	const restore = useRef<HTMLButtonElement | null>(null);
	const show = useCallback(
		(next: TextSelection) => {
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

// Dock only when the conversation (and an already-open thread) still have
// useful reading widths. Below that, cover their area, not the route's rail or
// frame. Logical coordinates keep the same arrangement in RTL.
export function bridgeAttachmentCanvasLayout(
	inlineRail: boolean,
	split: boolean,
) {
	if (inlineRail)
		return split
			? {
					dock: "@min-[1560px]/bridge:static @min-[1560px]/bridge:w-[min(30rem,44%)]",
					covered: "@max-[1560px]/bridge:invisible",
				}
			: {
					dock: "@min-[1160px]/bridge:static @min-[1160px]/bridge:w-[min(30rem,44%)]",
					covered: "@max-[1160px]/bridge:invisible",
				};
	return split
		? {
				dock: "@min-[1280px]/bridge:static @min-[1280px]/bridge:w-[min(30rem,44%)]",
				covered: "@max-[1280px]/bridge:invisible",
			}
		: {
				dock: "@min-[880px]/bridge:static @min-[880px]/bridge:w-[min(30rem,44%)]",
				covered: "@max-[880px]/bridge:invisible",
			};
}

export function BridgeAttachmentCanvas({
	selection,
	onClose,
	inlineRail,
	dock,
}: {
	selection: TextSelection;
	onClose: () => void;
	inlineRail: boolean;
	dock: string;
}) {
	useI18nLocale();
	const source = useBridgeFilePreview(selection);
	const closeButton = useRef<HTMLButtonElement>(null);
	useLayoutEffect(() => {
		if (selection.trigger.isConnected)
			closeButton.current?.focus({ preventScroll: true });
	}, [selection.trigger]);
	return (
		<aside
			aria-label={t("ui.canvas.shell.canvas")}
			data-bridge-attachment-canvas=""
			data-glass-region="canvas-content"
			className={cn(
				"panel-top-pad absolute inset-y-0 end-0 z-30 flex min-h-0 min-w-0 flex-col overflow-hidden bg-canvas",
				inlineRail ? "start-72" : "start-0",
				// Both edges, not the dock width, determine the contained overlay.
				"shrink-0",
				dock,
			)}
			onKeyDown={(event) => {
				if (
					event.key !== "Escape" ||
					event.defaultPrevented ||
					event.nativeEvent.isComposing ||
					pressLandsOnOverlay(event.target)
				)
					return;
				event.preventDefault();
				event.stopPropagation();
				onClose();
			}}
		>
			<header className="flex min-h-11 shrink-0 items-center gap-2 px-3">
				<FileText
					size={16}
					aria-hidden="true"
					className="shrink-0 text-ink-muted"
				/>
				<h2 className={cn("min-w-0 flex-1 text-body-sm", USER_CONTENT_CLASS)}>
					{selection.file.displayName ? (
						<FileNameLabel label={selection.file.displayName} available />
					) : (
						t("ui.teamBridge.attachmentCard.file")
					)}
				</h2>
				<Button
					ref={closeButton}
					variant="ghost"
					size="icon-sm"
					className="size-7 rounded-full [&_svg]:size-3.5"
					aria-label={t("ui.canvas.shell.close_canvas")}
					onClick={onClose}
				>
					<PanelRightClose aria-hidden="true" className="rtl:-scale-x-100" />
				</Button>
			</header>
			<div className="flex min-h-0 grow flex-col overflow-hidden">
				{source.status !== "text" ? (
					<BridgeFilePreviewFeedback state={source} request={selection} />
				) : selection.kind === "markdown" ? (
					<div
						className="min-h-0 grow overflow-auto overscroll-contain px-4 pt-2 pb-4"
						data-lo-pane-edge-cues=""
					>
						<TeamBridgeMarkdown passive>{source.text}</TeamBridgeMarkdown>
					</div>
				) : (
					/* The language helper can log unknown suffixes. An untrusted
						   filename must never go through that helper, even for highlighting. */
					<Suspense
						fallback={
							<BridgeFilePreviewFeedback state={{ status: "opening" }} />
						}
					>
						<ReadOnlyCanvasText text={source.text} privateContent tabStop />
					</Suspense>
				)}
			</div>
		</aside>
	);
}
