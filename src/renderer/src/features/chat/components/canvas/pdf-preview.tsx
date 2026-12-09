import type { CanvasDocument } from "@features/chat/types/canvas";
import { mimeTypeForPath } from "@features/chat/utils/file-kind";
import { Button } from "@shared/components/ui/button";
import { useFileBlobUrl } from "@shared/hooks/use-file-blob-url";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { type FC, memo, useEffect, useState } from "react";
import {
	FileViewerState,
	OpenInOsButton,
	ViewerChrome,
} from "./file-viewer-state";
import { watchPdfViewer } from "./pdf-viewer-poll";
import { useRightCanvasSurface } from "./right-canvas-surface-context";

/**
 * Chromium owns the document; the app owns byte access and failure recovery.
 * The frame's load event is NOT PDF readiness: our navigation guard once blocked
 * the built-in viewer after application/pdf had loaded. Main reads the parsed
 * result from that exact browser-owned guest. Unknown runtime shapes time out
 * visibly instead of leaving a successful-looking blank.
 */
const PdfPreviewAttempt: FC<{
	document: CanvasDocument;
	onRetry: () => void;
	reload: boolean;
}> = ({ document, onRetry, reload }) => {
	useI18nLocale();
	const { glassSurface } = useRightCanvasSurface();
	const state = useFileBlobUrl(document.path, {
		remoteDevice: document.remote?.deviceName,
		mtimeMs: document.lastAgentModified,
		mimeType: mimeTypeForPath(document.path),
		sizeBytes: document.sizeBytes,
		cachePolicy: reload ? "reload" : "reuse",
	});

	const [viewer, setViewer] = useState<"loading" | "ready" | "failed">(
		"loading",
	);
	useEffect(() => {
		if (state.status !== "ready") return;
		setViewer("loading");
		return watchPdfViewer(
			() =>
				typeof window.api?.pdfViewerStatus === "function"
					? window.api.pdfViewerStatus(state.url)
					: Promise.resolve("failed"),
			setViewer,
		);
	}, [state.status, state.url]);
	const retry = (
		<Button variant="secondary" size="sm" onClick={onRetry}>
			{t("ui.canvas.files.retry")}
		</Button>
	);

	/* The letterbox wears the PANE's ground (`canvas/index.tsx`): it is the pane's
	   body behind the document, so it takes the drawer's rung rather than the
	   conversation's `canvas`, which would leave the pane's tone under a changed
	   bar. */
	return (
		<div
			data-glass-plane={glassSurface ? "clear" : undefined}
			className={cn("flex h-full w-full flex-col bg-transparent")}
		>
			{/* Our chrome, and the only name on this surface: see the note above. */}
			<ViewerChrome path={document.path} />

			<div
				className={cn("relative min-h-0 flex-1")}
				// Driver contract: byte readiness alone does not mean PDFium parsed it.
				data-pdf-status={state.status === "ready" ? viewer : state.status}
			>
				{state.status === "ready" && viewer !== "failed" ? (
					<>
						<iframe
							src={`${state.url}#toolbar=0`}
							title={t("ui.canvas.pdf_preview.pdf", { title: document.title })}
							// Never hide the guest: Chromium can parse a hidden PDF yet never
							// start rasterizing it. The opaque sibling scrim owns loading.
							className={cn("h-full w-full border-0 bg-surface")}
						/>
						{viewer === "loading" ? (
							<div
								className={cn(
									"absolute inset-0 bg-[var(--lo-right-canvas-ground,var(--lo-canvas))]",
								)}
								aria-live="polite"
							>
								<FileViewerState
									quiet
									title={t("ui.canvas.pdf_preview.opening")}
								/>
							</div>
						) : null}
					</>
				) : state.status === "loading" ? (
					<FileViewerState quiet title={t("ui.canvas.pdf_preview.opening")} />
				) : state.status === "unavailable" && state.code === "too-large" ? (
					<FileViewerState
						title={t("ui.canvas.pdf_preview.too_large_to_preview")}
						detail={document.path}
					>
						<OpenInOsButton path={document.path} />
					</FileViewerState>
				) : (
					<FileViewerState
						title={
							state.status === "unavailable" && state.code === "not-found"
								? t("ui.canvas.pdf_preview.file_no_longer_exists")
								: t("ui.canvas.pdf_preview.this_pdf_could_not_be_opened")
						}
						detail={document.path}
					>
						{retry}
						<OpenInOsButton path={document.path} />
					</FileViewerState>
				)}
			</div>
		</div>
	);
};

const PdfPreviewComponent: FC<{ document: CanvasDocument }> = ({
	document,
}) => {
	const [attempt, setAttempt] = useState(0);
	return (
		<PdfPreviewAttempt
			key={`${document.path}:${document.lastAgentModified}:${document.sizeBytes}:${attempt}`}
			document={document}
			reload={attempt > 0}
			onRetry={() => setAttempt((value) => value + 1)}
		/>
	);
};

export const PdfPreview = memo(PdfPreviewComponent);
