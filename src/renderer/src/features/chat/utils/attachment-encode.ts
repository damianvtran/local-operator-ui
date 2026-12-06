/**
 * Composer attachments -> the wire's two halves.
 *
 * LIFTED FROM `chat-page.tsx` UNCHANGED when the mini restyle needed the same
 * encoding: the mini view consumes the shared composer, whose attach button and
 * paste path produce the same `attachments` list the chat's send receives, and a
 * second copy of this pipeline beside the first is how the two surfaces would
 * come to accept different files or bound them differently. The chat's send
 * imports `encodeAttachments` from here now; the mini's send calls it directly.
 *
 * TWO CARRIAGES, BECAUSE THE WIRE HAS TWO (attachment contract v1 §1.2/§1.3):
 * an image small enough for the inline body rides `sessionImage`, bounded
 * exactly as it always was; any other file is uploaded to the daemon's
 * attachment store and rides as a `{digest, name, mime_type, bytes, path}`
 * reference. The old pipeline admitted only the four image types and skipped
 * every other file in silence - the defect behind a PDF chip that reached
 * nobody (§Problem). A file this send cannot read or upload is now REPORTED and
 * the send refuses before admission, naming it, exactly as an unreadable image
 * already did.
 */

// Relative, not `@shared/i18n`: bundled by node tests without an alias map.
import { t } from "../../../../../i18n/messages";
import {
	type AttachmentUploadSource,
	DESKTOP_MESSAGE_MAX_FILES,
} from "../../../../../shared/attachment-upload";
import {
	DESKTOP_MESSAGE_BUDGET_BYTES,
	DESKTOP_MESSAGE_MAX_IMAGES,
} from "../../../../../shared/desktop-contract";
import {
	type PromptWireImage,
	type WireImage,
	type WireImageMime,
	type WireImageRef,
	boundImagesForBudget,
	isWireImageMime,
	isWireImageRef,
} from "./bound-image";
import { getFileName } from "./get-file-name";
import { messageBodyBytes } from "./message-budget";
import {
	isStagedImagePreviewUrl,
	parseStagedImageRefPath,
	registerStagedImageMeta,
	releaseStagedImagePreview,
	stagedImagePreviewMimeType,
	stagedImagePreviewName,
	stagedImagePreviewSize,
	unregisterStagedImageMeta,
} from "./staged-image-meta";

export {
	isStagedImagePreviewUrl,
	parseStagedImageRefPath,
	releaseStagedImagePreview,
	stagedImagePreviewMimeType,
	stagedImagePreviewName,
	stagedImagePreviewSize,
};

const IMAGE_DATA_URL = /^data:(image\/(png|jpeg|gif|webp));base64,(.+)$/;
const FILE_SCHEME = /^file:\/\//;
const STAGED_IMAGE_MAX = 32;

type StagedImageEntry = {
	name: string;
	explicitName: string | null;
	mimeType: WireImageMime;
	file: File;
	pending: Promise<WireImageRef | null>;
	resolved?: WireImageRef | null;
	/** True while still attached in a composer draft or in-flight send; never evicted while pinned. */
	pinned: boolean;
};

const stagedImageRefs = new Map<string, StagedImageEntry>();
const persistedDigestMeta = new Map<
	string,
	{ mimeType: WireImageMime; bytes?: number }
>();
let imageRefsCapability = false;

/** Record whether the active backend advertises `features.image_refs >= 1`. */
export function setImageRefsSupported(supported: boolean): void {
	imageRefsCapability = supported;
}

/** Whether pasted/dropped images should pre-upload as multipart digest refs. */
export function isImageRefsSupported(): boolean {
	return imageRefsCapability;
}

/** Access the in-flight multipart upload promise for a staged `blob:` preview URL. */
export function stagedImagePreviewPromise(
	path: string,
): Promise<WireImageRef | null> | null {
	return stagedImageRefs.get(path)?.pending ?? null;
}

/** Record MIME/byte metadata for a persisted `artifact:<digest>` composer image chip. */
export function rememberPersistedImageRefMeta(
	digest: string,
	mimeType: string | undefined,
	bytes?: number,
): void {
	if (!mimeType || !isWireImageMime(mimeType)) return;
	persistedDigestMeta.set(digest, { mimeType, bytes });
	while (persistedDigestMeta.size > 64) {
		const oldest = persistedDigestMeta.keys().next().value;
		if (oldest === undefined) break;
		persistedDigestMeta.delete(oldest);
	}
}

/** Release multiple staged `blob:` preview URLs (best-effort no-op for non-`blob:` paths). */
export function releaseStagedImagePreviews(paths: readonly string[]): void {
	for (const path of paths) {
		releaseStagedImagePreview(path);
	}
}

/** Test helper: release and clear all staged image previews and persisted ref metadata. */
export function __resetStagedImagePreviews(): void {
	for (const url of [...stagedImageRefs.keys()]) {
		releaseStagedImagePreview(url);
	}
	stagedImageRefs.clear();
	persistedDigestMeta.clear();
}

/**
 * Create a lightweight `blob:` object URL preview for a pasted/dropped image
 * and start its multipart `POST /v1/desktop/attachments` (`kind="image"`) upload
 * immediately so send only carries a ~120-byte digest reference.
 */
export function stageImagePreviewUpload(file: File): string | null {
	if (!isWireImageMime(file.type)) return null;
	const upload = window.api?.uploadAttachment;
	if (!upload || typeof URL?.createObjectURL !== "function") return null;
	const previewUrl = URL.createObjectURL(file);
	const mimeType = file.type;
	const ext =
		mimeType.split("/")[1] === "jpeg" ? "jpg" : mimeType.split("/")[1];
	const explicitName = file.name?.trim() || null;
	const name = explicitName ?? `pasted-image.${ext}`;
	const entry: StagedImageEntry = {
		name,
		explicitName,
		mimeType,
		file,
		pending: Promise.resolve(null),
		pinned: true,
	};
	entry.pending = file
		.arrayBuffer()
		.then((buf) =>
			upload({
				kind: "bytes",
				bytes: new Uint8Array(buf),
				mimeType,
				name,
				uploadKind: "image",
			}),
		)
		.then((result): WireImageRef | null => {
			if (!result.success) {
				entry.resolved = null;
				return null;
			}
			const stored = result.attachment;
			const resolvedMime = isWireImageMime(stored.mime_type)
				? stored.mime_type
				: mimeType;
			const ref: WireImageRef = {
				digest: stored.digest,
				mime_type: resolvedMime,
				bytes: stored.bytes,
			};
			entry.resolved = ref;
			rememberPersistedImageRefMeta(ref.digest, ref.mime_type, ref.bytes);
			return ref;
		})
		.catch(() => {
			entry.resolved = null;
			return null;
		});
	stagedImageRefs.set(previewUrl, entry);
	registerStagedImageMeta(previewUrl, {
		explicitName,
		mimeType,
		sizeBytes: file.size,
		onRelease: () => {
			stagedImageRefs.delete(previewUrl);
		},
	});
	// Only evict unpinned entries on cap overflow so an active staged chip in a
	// composer draft is never revoked mid-composition or misrouted as a disk path.
	if (stagedImageRefs.size > STAGED_IMAGE_MAX) {
		for (const [url, candidate] of stagedImageRefs) {
			if (stagedImageRefs.size <= STAGED_IMAGE_MAX) break;
			if (candidate.pinned) continue;
			stagedImageRefs.delete(url);
			unregisterStagedImageMeta(url);
			try {
				URL.revokeObjectURL(url);
			} catch {
				// Best-effort cleanup in non-browser hosts.
			}
		}
	}
	return previewUrl;
}

async function fileToBase64(file: File): Promise<string | null> {
	try {
		const bytes = new Uint8Array(await file.arrayBuffer());
		let binary = "";
		const chunk = 0x8000;
		for (let i = 0; i < bytes.length; i += chunk) {
			binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
		}
		return btoa(binary);
	} catch {
		return null;
	}
}

/**
 * One file the send could not carry, in the terms its refusal sentence needs.
 *
 * `kind` decides the sentence: a `read` failure is the old "may have been moved
 * or deleted"; an `upload` failure carries the daemon's own reason; `remote` is
 * the contract's v1 limit - a document cannot be attached to a conversation
 * another device owns, because the upload landed in THIS machine's store.
 */
export type StagedAttachmentFailure = {
	name: string;
	kind: "read" | "upload" | "remote";
	/** The daemon's sentence for an upload refusal; never shown for `read`. */
	detail?: string;
};

/** Which extensions map to which mime, for the four image types the runtime
 * accepts (`CanonicalContentBlock`'s encoder). */
export const IMAGE_MIME_BY_EXT: Record<
	string,
	"image/png" | "image/jpeg" | "image/gif" | "image/webp"
> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
};

/** The path a `file://` attachment names, with no scheme left on it. */
const pathOf = (attachment: string): string =>
	attachment.replace(FILE_SCHEME, "");

/**
 * Encode a composer's staged attachments for one send.
 *
 * `remoteOwned` is the contract's v1 refusal (§6b.2): the upload lands in this
 * machine's store, so a conversation whose owner is another device cannot
 * resolve the digest. Images keep today's peer staging and are still encoded;
 * only files are refused, by name, before anything is uploaded.
 *
 * The image budget is the SAME one as before - 880,000 bytes under the
 * backend's 900,000-byte control frame, images bounded client-side to the 1024px
 * long edge (`bound-image.ts` cites the constants). File REFERENCES are bounded
 * by count and by the wire schema's own caps, not by that image budget: a
 * reference is a digest and a path, not bytes, so `messageBodyBytes` is not the
 * place they are weighed.
 */
export type EncodeAttachmentsResult<
	TImage extends PromptWireImage = WireImage,
> = {
	images: TImage[];
	files: {
		digest: string;
		name?: string;
		mime_type?: string;
		bytes?: number;
		path?: string;
	}[];
	failures: StagedAttachmentFailure[];
	overflow: number;
	fileOverflow: number;
};

export async function encodeAttachments(
	attachments: string[],
	text: string,
	options: { remoteOwned?: boolean; imageRefs: true },
): Promise<EncodeAttachmentsResult<PromptWireImage>>;
export async function encodeAttachments(
	attachments: string[],
	text: string,
	options?: { remoteOwned?: boolean; imageRefs?: false },
): Promise<EncodeAttachmentsResult<WireImage>>;
export async function encodeAttachments(
	attachments: string[],
	text: string,
	options?: { remoteOwned?: boolean; imageRefs?: boolean },
): Promise<EncodeAttachmentsResult<PromptWireImage>>;
export async function encodeAttachments(
	attachments: string[],
	text: string,
	options?: { remoteOwned?: boolean; imageRefs?: boolean },
): Promise<EncodeAttachmentsResult<PromptWireImage>> {
	const images: PromptWireImage[] = [];
	const files: {
		digest: string;
		name?: string;
		mime_type?: string;
		bytes?: number;
		path?: string;
	}[] = [];
	const failures: StagedAttachmentFailure[] = [];
	const useImageRefs =
		options?.imageRefs === true &&
		!options?.remoteOwned &&
		typeof window.api?.uploadAttachment === "function";
	const isImageAttachment = (attachment: string): boolean => {
		if (attachment.startsWith("blob:") || stagedImageRefs.has(attachment))
			return true;
		if (parseStagedImageRefPath(attachment) !== null) return true;
		if (IMAGE_DATA_URL.test(attachment)) return true;
		const ext = attachment.split(".").pop()?.toLowerCase() ?? "";
		return Boolean(IMAGE_MIME_BY_EXT[ext]);
	};
	/*
	 * THE COUNT BEFORE THE COPIES. A draft with ten staged files must not upload
	 * ten files (up to 32 MB each) and then refuse because eight is the cap: the
	 * refusal is already decided by the staged list, so the upload loop is not
	 * allowed to run for a send that cannot be admitted.
	 */
	const stagedFiles = attachments.filter(
		(attachment) => !isImageAttachment(attachment),
	);
	const stagedImageCount = attachments.length - stagedFiles.length;
	const fileOverflow = Math.max(
		0,
		stagedFiles.length - DESKTOP_MESSAGE_MAX_FILES,
	);
	const imageOverflow = Math.max(
		0,
		stagedImageCount - DESKTOP_MESSAGE_MAX_IMAGES,
	);
	const uploadFiles = fileOverflow === 0;
	const uploadImages = useImageRefs && imageOverflow === 0;
	for (const attachment of attachments) {
		const staged = stagedImageRefs.get(attachment);
		if (staged) {
			// Short-circuit overflowing staged images instead of encoding megabytes
			// of base64 for a send already refused by `imageOverflow`.
			if (imageOverflow > 0) continue;
			if (uploadImages) {
				const ref = await staged.pending;
				if (ref) {
					images.push(ref);
					continue;
				}
			}
			// Transparent fallback to inline base64 when backend lacks `image_refs`,
			// conversation is remote-owned, or the pre-upload failed.
			const b64 = await fileToBase64(staged.file);
			if (b64) {
				images.push({ data_b64: b64, mime_type: staged.mimeType });
			} else {
				failures.push({ name: staged.name, kind: "read" });
			}
			continue;
		}
		if (attachment.startsWith("blob:")) {
			// Unknown or already-revoked `blob:` preview URL: fail explicitly as a
			// read failure and NEVER fall through to `{ kind: "path", path: "blob:..." }`.
			if (imageOverflow === 0) {
				failures.push({ name: getFileName(attachment), kind: "read" });
			}
			continue;
		}
		const persistedDigest = parseStagedImageRefPath(attachment);
		if (persistedDigest !== null) {
			if (imageOverflow > 0) continue;
			if (useImageRefs) {
				const meta = persistedDigestMeta.get(persistedDigest);
				images.push({
					digest: persistedDigest,
					mime_type: meta?.mimeType ?? "image/png",
					...(typeof meta?.bytes === "number" ? { bytes: meta.bytes } : {}),
				});
			} else {
				failures.push({
					name: getFileName(attachment),
					kind: options?.remoteOwned ? "remote" : "read",
				});
			}
			continue;
		}
		const dataUrl = IMAGE_DATA_URL.exec(attachment);
		if (dataUrl) {
			const mime = dataUrl[1] as WireImageMime;
			if (uploadImages && window.api?.uploadAttachment) {
				const uploaded = await window.api.uploadAttachment({
					kind: "dataUrl",
					dataUrl: attachment,
					name: getFileName(attachment),
					uploadKind: "image",
				});
				if (uploaded.success) {
					const stored = uploaded.attachment;
					images.push({
						digest: stored.digest,
						mime_type: isWireImageMime(stored.mime_type)
							? stored.mime_type
							: mime,
						bytes: stored.bytes,
					});
					continue;
				}
			}
			images.push({
				data_b64: dataUrl[3],
				mime_type: mime,
			});
			continue;
		}
		const ext = attachment.split(".").pop()?.toLowerCase() ?? "";
		const mime = IMAGE_MIME_BY_EXT[ext];
		if (mime) {
			const resolvedPath = pathOf(attachment);
			if (uploadImages && window.api?.uploadAttachment) {
				const uploaded = await window.api.uploadAttachment({
					kind: "path",
					path: resolvedPath,
					name: getFileName(attachment),
					uploadKind: "image",
				});
				if (uploaded.success) {
					const stored = uploaded.attachment;
					images.push({
						digest: stored.digest,
						mime_type: isWireImageMime(stored.mime_type)
							? stored.mime_type
							: mime,
						bytes: stored.bytes,
						origin_path: resolvedPath,
					});
					continue;
				}
				if (uploaded.code === "not-found" || uploaded.code === "not-a-file") {
					failures.push({ name: getFileName(attachment), kind: "read" });
					continue;
				}
				// Fall back transparently to inline base64 if upload was refused or
				// unsupported on an older backend.
			}
			/*
			 * A renderer with no `window.api.readFile` bridge cannot read any file at
			 * all, which is a fact about the context rather than about this
			 * attachment - but it is still a file the composer showed and the send
			 * would omit, so it is now reported instead of skipped (`attachment-read.ts`
			 * states both old skips where the sentence is built).
			 */
			if (!window.api?.readFile) {
				failures.push({ name: getFileName(attachment), kind: "read" });
				continue;
			}
			const read = await window.api.readFile(resolvedPath, "base64");
			if (read.success)
				images.push({
					data_b64: read.data,
					mime_type: mime,
					...(attachment.startsWith("data:")
						? {}
						: { origin_path: resolvedPath }),
				});
			else failures.push({ name: getFileName(attachment), kind: "read" });
			continue;
		}

		// Synthetic names for unnamed data URLs follow the active locale and become
		// upload metadata. Valid decoded names stay verbatim; the original dataUrl
		// (and therefore its bytes/MIME) is passed untouched, and stored metadata wins.
		const name = getFileName(attachment);
		if (options?.remoteOwned) {
			failures.push({ name, kind: "remote" });
			continue;
		}
		if (!uploadFiles) continue;
		const upload = window.api?.uploadAttachment;
		if (!upload) {
			failures.push({
				name,
				kind: "upload",
				detail: t("ui.chat.attachment_refusal.cannot_upload"),
			});
			continue;
		}
		const source: AttachmentUploadSource = attachment.startsWith("data:")
			? { kind: "dataUrl", dataUrl: attachment, name }
			: { kind: "path", path: pathOf(attachment), name };
		const result = await upload(source);
		if (!result.success) {
			// The daemon's own sentence is the detail - an oversize refusal names the
			// size, an unreachable daemon says so - rather than this layer guessing
			// a cause it does not know.
			failures.push({ name, kind: "upload", detail: result.error });
			continue;
		}
		const stored = result.attachment;
		files.push({
			digest: stored.digest,
			name: stored.name ?? name,
			mime_type: stored.mime_type,
			bytes: stored.bytes,
			...(stored.path ? { path: stored.path } : {}),
		});
	}
	const overflow = Math.max(
		imageOverflow,
		images.length - DESKTOP_MESSAGE_MAX_IMAGES,
	);
	const cappedImages = images.slice(0, DESKTOP_MESSAGE_MAX_IMAGES);
	const inlineIndices: number[] = [];
	const inlineImages: WireImage[] = [];
	for (let i = 0; i < cappedImages.length; i += 1) {
		const img = cappedImages[i];
		if (!isWireImageRef(img)) {
			inlineIndices.push(i);
			inlineImages.push(img);
		}
	}
	let finalImages: PromptWireImage[] = cappedImages;
	if (inlineImages.length > 0) {
		const refImages = cappedImages.filter(isWireImageRef);
		const bounded = await boundImagesForBudget(
			inlineImages,
			DESKTOP_MESSAGE_BUDGET_BYTES,
			(candidate) => messageBodyBytes(text, [...refImages, ...candidate]),
		);
		finalImages = cappedImages.slice();
		for (let i = 0; i < inlineIndices.length; i += 1) {
			finalImages[inlineIndices[i]] = bounded[i];
		}
	}
	return {
		images: finalImages,
		files: files.slice(0, DESKTOP_MESSAGE_MAX_FILES),
		failures,
		overflow,
		fileOverflow,
	};
}
