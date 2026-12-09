import { useEverInView } from "@shared/hooks/use-ever-in-view";
import { t } from "@shared/i18n";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
	BRIDGE_AUTO_RASTER_MAX_BYTES,
	type BridgeGalleryImage,
	canAutoReadRaster,
} from "./attachment-model";
import { type BridgeImageSlot, FileNameLabel } from "./bridge-attachment-group";
import {
	type BridgeFilePreviewState,
	bridgeFileSaveFeedback,
	bridgePreviewIssue,
	useBridgeFilePreview,
} from "./bridge-file-preview";
import { InlineImageTile } from "./inline-image-tile";
import { type ReadBridgeFile, useBridgeFileSave } from "./use-bridge-file-save";

export type BridgeFileSlide = Extract<BridgeGalleryImage, { source: "file" }>;

/** Mounted once per admitted descriptor/binding, not once per consumer. A
 * visible tile and dialog can both appear while the same relay is pending. */
export function BridgeFileImageSource({
	image,
	binding,
	readFile,
	automatic,
	publish,
}: {
	image: BridgeFileSlide;
	binding: string;
	readFile: ReadBridgeFile;
	automatic: boolean;
	publish: (binding: string, view?: BridgeFilePreviewState) => void;
}) {
	// The mount key owns the descriptor and first admission. Opening the
	// lightbox during an automatic read, or an identical poll, isn't a new read.
	const [request] = useState(() => ({
		file: image.file,
		index: image.index,
		kind: image.kind,
		readFile,
		maxRasterBytes: automatic ? BRIDGE_AUTO_RASTER_MAX_BYTES : undefined,
	}));
	const view = useBridgeFilePreview(request);
	useLayoutEffect(() => {
		publish(binding, view);
		return () => publish(binding);
	}, [binding, publish, view]);
	return null;
}

export function BridgeFileImageTile({
	image,
	binding,
	position,
	count,
	slot,
	readFile,
	view,
	admit,
	refuse,
	onOpen,
}: {
	image: BridgeFileSlide;
	binding: string;
	position: number;
	count: number;
	slot: BridgeImageSlot;
	readFile: ReadBridgeFile;
	view?: BridgeFilePreviewState;
	admit: (binding: string) => void;
	refuse: (binding: string) => void;
	onOpen: (key: string, button: HTMLButtonElement) => void;
}) {
	const { file, index, key } = image;
	// Use the real clipped transcript viewport, not virtualizer overscan. A
	// host without an observer can still open a file with the explicit trigger.
	const automatic =
		canAutoReadRaster(file) && typeof IntersectionObserver !== "undefined";
	const [watch, seen] = useEverInView("0px");
	useEffect(() => {
		if (automatic && seen) admit(binding);
	}, [automatic, seen, admit, binding]);
	const trigger = useRef<HTMLButtonElement>(null);
	const fileNameId = useId();
	const saveButton = useRef<HTMLButtonElement>(null);
	const { offersSave, phase, save } = useBridgeFileSave(
		file,
		index,
		readFile,
		() => {
			if (document.activeElement === saveButton.current)
				trigger.current?.focus({ preventScroll: true });
			refuse(binding);
		},
	);
	const allowsSave =
		!view || view.status === "image" || ("canSave" in view && view.canSave);
	const values = { index: String(position + 1), count: String(count) };
	return (
		<InlineImageTile
			url={view?.status === "image" ? view.url : null}
			box={slot.box}
			fit={slot.fit}
			overflow={slot.overflow}
			separateOverflow={slot.separateOverflow}
			label={t("ui.teamBridge.attachments.position", values)}
			openLabel={t("ui.teamBridge.attachments.open", values)}
			buttonRef={trigger}
			tileRef={automatic ? watch : undefined}
			busy={view?.status === "opening" || undefined}
			onOpen={() => {
				if (trigger.current) onOpen(key, trigger.current);
			}}
			onDownload={offersSave && allowsSave ? () => void save() : undefined}
			fileControls={{
				fileNameId,
				fileName: (
					<FileNameLabel
						id={fileNameId}
						label={file.displayName ?? ""}
						available={offersSave}
					/>
				),
				deferred: !view,
				failure:
					view && "canSave" in view
						? bridgePreviewIssue(view.status)
						: undefined,
				saveRef: saveButton,
				saving: phase === "saving",
				saveFeedback: bridgeFileSaveFeedback(phase),
			}}
		/>
	);
}
