import { FileViewerState } from "@features/chat/components/canvas/file-viewer-state";
import { decodePreviewText } from "@features/chat/utils/decode-preview-text";
import { MAX_EAGER_READ_BYTES } from "@features/chat/utils/viewer-routing";
import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useLayoutEffect, useState } from "react";
import {
	type BridgeFileDescriptor,
	type BridgeFilePreviewKind,
	filePreviewKind,
	isBridgeRaster,
} from "./attachment-model";
import { acceptsBridgeRaster } from "./bridge-file-preview-model";
import { type ReadBridgeFile, useBridgeFileSave } from "./use-bridge-file-save";

export type BridgeFilePreviewRequest = {
	file: BridgeFileDescriptor;
	index: number;
	kind: BridgeFilePreviewKind;
	readFile: ReadBridgeFile;
};

export type BridgeFilePreviewState =
	| { status: "opening" }
	| { status: "text"; text: string }
	| { status: "image"; url: string }
	| { status: "unreadable" | "unavailable" | "too_large"; canSave: boolean };

const OPENING = { status: "opening" } as const;
const UNAVAILABLE = { status: "unavailable", canSave: false } as const;

/** One selected file, not a cache. The relay has no cancellation IPC; layout
 * cleanup fences its reply and revokes the old URL before the next selection
 * can paint. No object URL is ever created for untrusted or superseded bytes. */
export function useBridgeFilePreview(
	request: BridgeFilePreviewRequest | null,
): BridgeFilePreviewState {
	const [result, setResult] = useState<{
		request: BridgeFilePreviewRequest;
		view: BridgeFilePreviewState;
	} | null>(null);
	const current =
		request && filePreviewKind(request.file) === request.kind ? request : null;
	useLayoutEffect(() => {
		setResult(null);
		if (!current) return;
		const { file, kind, readFile } = current;
		const raster = isBridgeRaster(kind);
		let live = true;
		let url: string | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = file.expiresAt ? Date.parse(file.expiresAt) : 0;
		const revoke = () => {
			live = false;
			clearTimeout(timer);
			if (url) URL.revokeObjectURL(url);
			url = undefined;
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
		if (!raster && file.size > MAX_EAGER_READ_BYTES) {
			finish({ status: "too_large", canSave: true });
			return revoke;
		}
		void readFile(file)
			.then((bytes) => {
				if (!live) return;
				if (filePreviewKind(file) !== kind) return finish(UNAVAILABLE);
				if (raster) {
					if (!acceptsBridgeRaster(bytes, kind))
						return finish({ status: "unreadable", canSave: true });
					url = URL.createObjectURL(
						new Blob([bytes as BlobPart], { type: kind }),
					);
					return finish({ status: "image", url });
				}
				if (bytes.byteLength > MAX_EAGER_READ_BYTES)
					return finish({ status: "too_large", canSave: true });
				const text = decodePreviewText(bytes);
				finish(
					text === null
						? { status: "unreadable", canSave: true }
						: { status: "text", text },
				);
			})
			.catch((error: unknown) => {
				if (!live) return;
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
	// A blob that passed its header checks but failed Chromium's image decode
	// lands here too. It is a local decode failure, not a member relay refusal.
	const canSave = state.status === "image" || state.canSave;
	return (
		<FileViewerState
			title={
				state.status === "too_large"
					? t("ui.canvas.files.tooLarge")
					: state.status === "unavailable"
						? t("ui.teamBridge.attachments.preview_unavailable")
						: t("ui.canvas.files.unreadable")
			}
		>
			{canSave && request && <BridgePreviewSave request={request} />}
		</FileViewerState>
	);
}

function BridgePreviewSave({
	request: { file, index, readFile },
}: { request: BridgeFilePreviewRequest }) {
	const { offersSave, phase, save } = useBridgeFileSave(file, index, readFile);
	const status =
		phase === "failed"
			? t("ui.teamBridge.fileCard.save_failed")
			: phase === "too_large"
				? t("ui.teamBridge.fileCard.too_large")
				: phase === "expired"
					? t("ui.teamBridge.fileCard.expired")
					: phase === "unavailable"
						? t("ui.teamBridge.fileCard.unavailable")
						: null;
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
