import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useLayoutEffect, useState } from "react";
import { FileViewerState } from "../../chat/components/canvas/file-viewer-state";
import { decodePreviewText } from "../../chat/utils/decode-preview-text";
import { MAX_EAGER_READ_BYTES } from "../../chat/utils/preview-byte-limit";
import {
	type BridgeByteViewKind,
	type BridgeFileDescriptor,
	filePlaybackKind,
	filePreviewKind,
	isBridgeRaster,
} from "./attachment-model";
import { acceptsBridgeRaster } from "./bridge-file-preview-model";
import { acceptsBridgePlayback } from "./bridge-playback-model";
import { type ReadBridgeFile, useBridgeFileSave } from "./use-bridge-file-save";

export type BridgeFilePreviewRequest = {
	file: BridgeFileDescriptor;
	index: number;
	kind: BridgeByteViewKind;
	readFile: ReadBridgeFile;
	/** Advertised lengths can be wrong; enforce the automatic budget on bytes too. */
	maxRasterBytes?: number;
};

export type BridgeFilePreviewState =
	| { status: "opening" }
	| { status: "text"; text: string }
	| { status: "image" | "media"; url: string }
	| { status: "unreadable" | "unavailable" | "too_large"; canSave: boolean };

const OPENING = { status: "opening" } as const;
const UNAVAILABLE = { status: "unavailable", canSave: false } as const;
const UNREADABLE = { status: "unreadable", canSave: true } as const;
const TOO_LARGE = { status: "too_large", canSave: true } as const;

function mayPreview({ file, kind }: BridgeFilePreviewRequest) {
	return (filePreviewKind(file) ?? filePlaybackKind(file)) === kind;
}

/** One admitted file, scoped to its row or drawer. The relay has no cancellation
 * IPC; layout cleanup fences its reply and revokes the source before a new
 * binding can paint. No URL is created for untrusted or superseded bytes. */
export function useBridgeFilePreview(
	request: BridgeFilePreviewRequest | null,
): BridgeFilePreviewState {
	const [result, setResult] = useState<{
		request: BridgeFilePreviewRequest;
		view: BridgeFilePreviewState;
	} | null>(null);
	const current = request && mayPreview(request) ? request : null;
	useLayoutEffect(() => {
		setResult(null);
		if (!current) return;
		const { file, kind, readFile, maxRasterBytes } = current;
		const text = kind === "text" || kind === "markdown";
		let live = true;
		let url: string | undefined;
		let decoding: HTMLImageElement | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = file.expiresAt ? Date.parse(file.expiresAt) : 0;
		const releaseSource = () => {
			decoding?.removeAttribute("src");
			if (url) URL.revokeObjectURL(url);
			url = undefined;
		};
		const revoke = () => {
			live = false;
			clearTimeout(timer);
			releaseSource();
		};
		const finish = (view: BridgeFilePreviewState) =>
			setResult({ request: current, view });
		const expire = () => {
			const left = deadline - Date.now();
			if (left <= 0) {
				revoke();
				finish(UNAVAILABLE);
			} else {
				// Browser timers take a signed 32-bit delay; retention is much longer.
				timer = setTimeout(expire, Math.min(left, 0x7fffffff));
			}
		};
		if (deadline > 0) expire();
		if (!live) return revoke;
		if (text && file.size > MAX_EAGER_READ_BYTES) {
			finish(TOO_LARGE);
			return revoke;
		}
		// A layout effect can be torn down before its first microtask (notably
		// StrictMode's probe mount). Don't commission a relay for that binding.
		void Promise.resolve()
			.then(async () => {
				if (!live) return;
				if (!mayPreview(current)) return finish(UNAVAILABLE);
				const bytes = await readFile(file);
				if (!live) return;
				if (!mayPreview(current)) return finish(UNAVAILABLE);
				if (text) {
					if (bytes.byteLength > MAX_EAGER_READ_BYTES) return finish(TOO_LARGE);
					const decoded = decodePreviewText(bytes);
					return finish(
						decoded === null ? UNREADABLE : { status: "text", text: decoded },
					);
				}
				const raster = isBridgeRaster(kind);
				if (
					raster &&
					maxRasterBytes !== undefined &&
					bytes.byteLength > maxRasterBytes
				)
					return finish(TOO_LARGE);
				if (
					!(raster
						? acceptsBridgeRaster(bytes, kind)
						: acceptsBridgePlayback(bytes, kind))
				)
					return finish(UNREADABLE);
				url = URL.createObjectURL(
					new Blob([bytes as BlobPart], { type: kind }),
				);
				if (!raster) return finish({ status: "media", url });

				// One real decode admission, even for overflow slides that have no
				// transcript <img>. Tile, filmstrip and dialog share this one URL.
				const image = new window.Image();
				decoding = image;
				image.src = url;
				try {
					await image.decode();
				} catch {
					if (!live) return;
					releaseSource();
					return finish(UNREADABLE);
				} finally {
					decoding = undefined;
				}
				if (!live || !url) return;
				if (!mayPreview(current)) {
					releaseSource();
					return finish(UNAVAILABLE);
				}
				return finish({ status: "image", url });
			})
			.catch((error: unknown) => {
				if (!live) return;
				releaseSource();
				// A refused read (including wrong owner or gone) never offers a second
				// authority or a download. A local format/size failure is different.
				const status = (error as { status?: unknown } | null)?.status;
				finish(
					status === 413
						? { status: "too_large", canSave: false }
						: UNAVAILABLE,
				);
			});
		return revoke;
	}, [current]);
	return current
		? result?.request === current
			? result.view
			: OPENING
		: UNAVAILABLE;
}

export function BridgeFilePreviewFeedback({
	state,
	request,
}: {
	state: BridgeFilePreviewState;
	request?: BridgeFilePreviewRequest;
}) {
	useI18nLocale();
	if (state.status === "opening") {
		return (
			<div aria-live="polite" className="h-full">
				<FileViewerState quiet title={t("ui.common.viewer.opening")} />
			</div>
		);
	}
	if (state.status === "text") return null;
	// An unexpected decoder error in a viewer is local, not a relay refusal.
	const canSave =
		state.status === "image" ||
		state.status === "media" ||
		("canSave" in state && state.canSave);
	return (
		<FileViewerState title={bridgePreviewIssue(state.status)}>
			{canSave && request && <BridgePreviewSave request={request} />}
		</FileViewerState>
	);
}

export function bridgePreviewIssue(status: BridgeFilePreviewState["status"]) {
	return status === "too_large"
		? t("ui.canvas.files.tooLarge")
		: status === "unavailable"
			? t("ui.teamBridge.attachments.preview_unavailable")
			: t("ui.canvas.files.unreadable");
}

export function bridgeFileSaveFeedback(
	phase: ReturnType<typeof useBridgeFileSave>["phase"],
) {
	return phase === "failed"
		? t("ui.teamBridge.fileCard.save_failed")
		: phase === "too_large"
			? t("ui.teamBridge.fileCard.too_large")
			: phase === "expired"
				? t("ui.teamBridge.fileCard.expired")
				: phase === "unavailable"
					? t("ui.teamBridge.fileCard.unavailable")
					: null;
}

function BridgePreviewSave({
	request: { file, index, readFile },
}: { request: BridgeFilePreviewRequest }) {
	const { offersSave, phase, save } = useBridgeFileSave(file, index, readFile);
	const status = bridgeFileSaveFeedback(phase);
	return (
		<div className="space-y-2">
			<Button
				size="sm"
				variant="secondary"
				aria-disabled={!offersSave || phase === "saving" || undefined}
				aria-busy={phase === "saving" || undefined}
				onClick={() => void save()}
			>
				{phase === "saving"
					? t("ui.teamBridge.fileCard.saving")
					: t("ui.chat.image_actions.save_as")}
			</Button>
			{status && (
				<output className="block text-body-sm text-ink-muted">{status}</output>
			)}
		</div>
	);
}
