import { AnnotationMode, VerbosityLevel, getDocument } from "pdfjs-dist";
// PDF.js registers its parser here. Its in-process transport stays inside this
// dedicated worker; no worker failure can move PDF parsing to the app window.
import "pdfjs-dist/build/pdf.worker.min.mjs";
import {
	PDF_COVER_MAX_PIXELS,
	PDF_COVER_MAX_RGBA_BYTES,
	PDF_COVER_MAX_SIDE,
	hasPdfCoverHeader,
	pdfCoverScale,
} from "./bridge-pdf-cover-limits";

type ScratchCanvas = { canvas: OffscreenCanvas | null; context: unknown };
function checkCanvasSize(width: number, height: number) {
	if (
		!Number.isSafeInteger(width) ||
		!Number.isSafeInteger(height) ||
		width < 1 ||
		height < 1 ||
		width * height > PDF_COVER_MAX_PIXELS
	)
		throw new Error();
}

/** The display API's temporary canvas factory, confined to worker memory. */
class CoverCanvasFactory {
	create(width: number, height: number) {
		checkCanvasSize(width, height);
		const canvas = new OffscreenCanvas(width, height);
		return { canvas, context: canvas.getContext("2d") };
	}
	reset({ canvas }: ScratchCanvas, width: number, height: number) {
		checkCanvasSize(width, height);
		if (!canvas) throw new Error();
		canvas.width = width;
		canvas.height = height;
	}
	destroy(surface: ScratchCanvas) {
		if (surface.canvas) surface.canvas.width = surface.canvas.height = 0;
		surface.canvas = null;
		surface.context = null;
	}
	getNoAlphaContext(canvas: OffscreenCanvas) {
		return canvas.getContext("2d", { alpha: false });
	}
}

async function rasterize(data: Uint8Array): Promise<ImageBitmap | null> {
	if (!hasPdfCoverHeader(data)) return null;
	const loading = getDocument({
		data,
		stopAtErrors: true,
		verbosity: VerbosityLevel.ERRORS,
		disableRange: true,
		disableStream: true,
		disableAutoFetch: true,
		enableXfa: false,
		useWasm: false,
		useWorkerFetch: false,
		disableWorkerRendering: true,
		isImageDecoderSupported: false,
		maxImageSize: PDF_COVER_MAX_PIXELS,
		canvasMaxAreaInBytes: PDF_COVER_MAX_RGBA_BYTES,
		CanvasFactory: CoverCanvasFactory,
		// Only the worker's FontFaceSet is supplied: embedded and local system
		// fonts are usable, but there is no DOM and no font/CMap/ICC asset URL.
		ownerDocument: {
			fonts: (self as unknown as Pick<Document, "fonts">).fonts,
		} as HTMLDocument,
	});
	let canvas: OffscreenCanvas | null = null;
	try {
		const pdf = await loading.promise;
		// A password prompt is never installed. Permissions also detect an
		// encrypted PDF that opens without a password (e.g. print-restricted).
		if ((await pdf.getPermissions()) !== null) return null;
		const page = await pdf.getPage(1);
		const natural = page.getViewport({ scale: 1 });
		const scale = pdfCoverScale(natural.width, natural.height);
		if (scale === null) return null;
		const viewport = page.getViewport({ scale });
		canvas = new OffscreenCanvas(
			Math.min(PDF_COVER_MAX_SIDE, Math.ceil(viewport.width)),
			Math.min(PDF_COVER_MAX_SIDE, Math.ceil(viewport.height)),
		);
		const render = page.render({
			// The display API types its canvas as a DOM element; its paint path
			// only uses the dimensions and 2D methods also present offscreen.
			canvas: canvas as unknown as HTMLCanvasElement,
			viewport,
			annotationMode: AnnotationMode.DISABLE,
		});
		try {
			await render.promise;
		} catch {
			render.cancel();
			return null;
		}
	} finally {
		await loading.destroy();
	}
	return canvas.transferToImageBitmap();
}

// One request per worker. The renderer terminates it on settle, failure or
// unmount, so even a stuck parser cannot retain a grant or block the app thread.
self.addEventListener(
	"message",
	async ({ data }: MessageEvent<ArrayBuffer>) => {
		let bitmap: ImageBitmap | null = null;
		try {
			bitmap = await rasterize(new Uint8Array(data));
		} catch {
			// Do not surface parser diagnostics that can contain document content.
		}
		self.postMessage(bitmap, { transfer: bitmap ? [bitmap] : [] });
	},
	{ once: true },
);
