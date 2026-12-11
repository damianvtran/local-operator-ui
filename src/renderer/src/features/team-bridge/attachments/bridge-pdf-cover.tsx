import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { Spinner } from "@shared/components/common/spinner";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Eye, FileText } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { type BridgeFileDescriptor, fileView } from "./attachment-model";
import {
	PDF_COVER_EAGER_MAX_BYTES,
	PDF_COVER_MAX_BYTES,
	hasPdfCoverHeader,
} from "./bridge-pdf-cover-limits";
import type { ReadBridgeFile } from "./use-bridge-file-save";

export type BridgePdfCoverAccess = {
	activation: "visible" | "on-request";
	/** Render lifetime only; the captured reader still owns the byte authority. */
	scopeKey: string;
};

type Activation = BridgePdfCoverAccess["activation"];

function offersPdfCover(file: BridgeFileDescriptor, maxBytes: number): boolean {
	// The S3b class is byte-sniffed at upload; the name isn't an input to
	// admission. The response remains download-only on the wire.
	return (
		Boolean(file.id) &&
		file.fileClass === "pdf" &&
		fileView(file) === "available" &&
		Number.isSafeInteger(file.size) &&
		file.size >= 5 &&
		file.size <= maxBytes
	);
}

export function pdfCoverActivation(
	file: BridgeFileDescriptor,
	policy: Activation,
): Activation | null {
	if (!offersPdfCover(file, PDF_COVER_MAX_BYTES)) return null;
	return policy === "visible" && file.size <= PDF_COVER_EAGER_MAX_BYTES
		? "visible"
		: "on-request";
}

function createCoverQueue() {
	const normal: (() => Promise<void>)[] = [];
	const priority: (() => Promise<void>)[] = [];
	let running = false;
	const drain = () => {
		if (running) return;
		const next = priority.shift() ?? normal.shift();
		if (!next) return;
		running = true;
		void next();
	};
	return (signal: AbortSignal, run: () => Promise<void>, prioritize = false) =>
		new Promise<void>((resolve, reject) => {
			if (signal.aborted) return resolve();
			const queue = prioritize ? priority : normal;
			const discard = () => {
				const index = queue.indexOf(next);
				if (index !== -1) queue.splice(index, 1);
				resolve();
			};
			const next = async () => {
				// Only queued jobs can release on abort. An active read has to
				// wait for the IPC reply even after its surface is gone.
				signal.removeEventListener("abort", discard);
				try {
					if (!signal.aborted) await run();
					resolve();
				} catch (error) {
					reject(error);
				} finally {
					running = false;
					drain();
				}
			};
			signal.addEventListener("abort", discard, { once: true });
			queue.push(next);
			drain();
		});
}

// Per renderer, an automatic read cannot occupy the explicit read lane. Each
// lane owns at most one input through the raster wait and cleanup, while all
// surfaces share one worker with priority for queued explicit previews.
const readLanes = {
	visible: createCoverQueue(),
	"on-request": createCoverQueue(),
};
const rasterQueue = createCoverQueue();

function CoverSurface({
	file,
	readFile,
	activation,
}: {
	file: BridgeFileDescriptor;
	readFile: ReadBridgeFile;
	activation: Activation;
}) {
	const host = useRef<HTMLDivElement>(null);
	const canvas = useRef<HTMLCanvasElement>(null);
	const [phase, setPhase] = useState<
		"idle" | "loading" | "ready" | "unavailable"
	>("idle");
	// The card remounts this surface on any byte-relevant key change; a fresh
	// normalization of the same descriptor should not issue another read.
	const boundFile = useRef(file).current;
	useLayoutEffect(() => {
		const target = host.current;
		const surface = canvas.current;
		if (!target || !surface) return;
		const maxBytes =
			activation === "visible"
				? PDF_COVER_EAGER_MAX_BYTES
				: PDF_COVER_MAX_BYTES;
		let request: { controller: AbortController; started: boolean } | null =
			null;
		let settled = false;
		let disposed = false;
		let expiryTimer: ReturnType<typeof setTimeout> | undefined;
		const clear = () => {
			surface.width = surface.height = 0;
		};
		const stop = () => {
			request?.controller.abort();
			request = null;
		};
		const unavailable = () => {
			settled = true;
			clear();
			setPhase("unavailable");
		};
		const rasterize = async (bytes: Uint8Array, signal: AbortSignal) => {
			if (!offersPdfCover(boundFile, maxBytes)) return unavailable();
			const { renderBridgePdfCover } = await import(
				"./bridge-pdf-cover-renderer"
			);
			const bitmap = await renderBridgePdfCover(bytes, signal);
			try {
				signal.throwIfAborted();
				if (!bitmap || !offersPdfCover(boundFile, maxBytes))
					return unavailable();
				const context = surface.getContext("2d");
				if (!context) return unavailable();
				surface.width = bitmap.width;
				surface.height = bitmap.height;
				context.drawImage(bitmap, 0, 0);
				settled = true;
				setPhase("ready");
			} finally {
				bitmap?.close();
			}
		};
		const start = () => {
			if (request || settled || disposed) return;
			const controller = new AbortController();
			const job = { controller, started: false };
			request = job;
			const { signal } = controller;
			setPhase("loading");
			void readLanes[activation](signal, async () => {
				job.started = true;
				if (!offersPdfCover(boundFile, maxBytes)) return unavailable();
				const bytes = await readFile(boundFile);
				signal.throwIfAborted();
				if (
					!offersPdfCover(boundFile, maxBytes) ||
					!hasPdfCoverHeader(bytes, maxBytes)
				)
					return unavailable();
				await rasterQueue(
					signal,
					() => rasterize(bytes, signal),
					activation === "on-request",
				);
			})
				.catch(() => {
					if (!signal.aborted) unavailable();
				})
				.finally(() => {
					if (request === job) request = null;
				});
		};
		// Do not leave a cover visible past the recorded deadline if the message
		// doesn't otherwise rerender. Long retention can exceed a timer's range.
		const expires = Date.parse(boundFile.expiresAt ?? "");
		const watchExpiry = () => {
			if (disposed || !(expires > 0)) return;
			const remaining = expires - Date.now();
			if (remaining <= 0) {
				stop();
				unavailable();
			} else {
				expiryTimer = setTimeout(watchExpiry, Math.min(remaining, 2 ** 31 - 1));
			}
		};
		watchExpiry();
		const observer =
			activation === "visible" && typeof IntersectionObserver !== "undefined"
				? new IntersectionObserver((entries) => {
						if (disposed) return;
						if (entries.at(-1)?.isIntersecting) start();
						else if (request && !request.started) {
							// Drop queued work. The existing IPC read cannot be
							// cancelled; don't repeat it when scrolling back.
							stop();
							setPhase("idle");
						}
					})
				: null;
		observer?.observe(target);
		if (activation === "on-request") start();
		return () => {
			disposed = true;
			observer?.disconnect();
			clearTimeout(expiryTimer);
			stop();
			clear();
		};
	}, [boundFile, readFile, activation]);
	return (
		<div
			ref={host}
			data-bridge-pdf-cover={phase}
			aria-busy={phase === "loading" || undefined}
			className="flex h-32 w-full items-center justify-center overflow-hidden rounded-sm bg-elevated"
		>
			<div
				aria-hidden="true"
				className={phase === "ready" ? "contents" : "hidden"}
			>
				<canvas
					ref={canvas}
					width={0}
					height={0}
					className={cn(
						"max-h-full max-w-full object-contain",
						USER_CONTENT_CLASS,
					)}
				/>
			</div>
			{phase === "idle" && (
				<FileText size={24} aria-hidden="true" className="text-ink-muted" />
			)}
			{phase === "loading" && <Spinner size="sm" />}
			{phase === "unavailable" && (
				<span
					aria-live="polite"
					className="px-2 text-center text-meta-sm text-ink-muted"
				>
					{t("ui.teamBridge.attachments.preview_unavailable")}
				</span>
			)}
		</div>
	);
}

export function BridgePdfCover({
	file,
	readFile,
	activation,
}: {
	file: BridgeFileDescriptor;
	readFile: ReadBridgeFile;
	activation: Activation;
}) {
	useI18nLocale();
	const [expanded, setExpanded] = useState(false);
	return (
		<div className="flex w-full shrink-0 flex-col gap-2">
			{activation === "on-request" && (
				<button
					type="button"
					aria-expanded={expanded}
					data-bridge-pdf-cover-trigger=""
					className="flex min-h-8 items-center gap-1.5 self-start rounded-xs px-1 text-meta text-ink-muted hover:bg-row-hover hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
					onClick={() => setExpanded((open) => !open)}
				>
					<Eye size={16} aria-hidden="true" />
					{t("ui.common.file_actions.preview")}
				</button>
			)}
			{(activation === "visible" || expanded) && (
				<CoverSurface file={file} readFile={readFile} activation={activation} />
			)}
		</div>
	);
}
