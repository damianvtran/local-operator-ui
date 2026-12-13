import type { ChatFile, ChatImage } from "./canonical-sessions-store";

export function isChatImageRef(
	image: ChatImage,
): image is Extract<ChatImage, { digest: string }> {
	return "digest" in image && typeof image.digest === "string";
}

/**
 * The echo's view of the files a press uploaded.
 *
 * The id shape matches `extractDocuments`'s (`${recordId}:doc:${n}`), so the
 * optimistic row and the owner's durable row coalesce onto the same keys rather
 * than remounting every file card when the send is confirmed.
 */
export function documentsOf(files: readonly ChatFile[], recordId: string) {
	return files.map((file, index) => ({
		id: `${recordId}:doc:${index}`,
		attachment: file.digest,
		filename: file.name ?? "Attached file",
		mimeType: file.mime_type ?? "application/octet-stream",
		path: file.path ?? null,
		// The client's FileRef carries no store path (contract §1.2), so an echo
		// paints without one; the owner's durable row supplies it when it lands.
		storedPath: null,
		bytes: file.bytes ?? 0,
	}));
}

// Keep the owner's extractImages/extractDocuments keys through a cold seed,
// live echo and hydration, whichever session surface initiates the press.
export function pendingMessageMedia(
	id: string,
	images: readonly ChatImage[] = [],
	files: readonly ChatFile[] = [],
) {
	return {
		images: images.map((image, index) => ({
			id: `${id}:${index}`,
			data: isChatImageRef(image) ? null : image.data_b64,
			attachment: isChatImageRef(image) ? image.digest : null,
			mimeType: image.mime_type,
		})),
		documents: documentsOf(files, id),
	};
}
