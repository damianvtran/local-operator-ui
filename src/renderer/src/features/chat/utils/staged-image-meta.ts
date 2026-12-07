/**
 * Lightweight zero-dependency metadata registry for staged composer image
 * `blob:` object URLs and persisted `digest` references.
 *
 * Kept separate from `attachment-encode.ts` so `get-file-name.ts`,
 * `file-kind.ts`, `attachments-preview.tsx`, and `conversation-input-store.ts`
 * can read/release preview metadata without circular imports or dragging the
 * full upload pipeline into small unit bundles.
 */

export type StagedImageMeta = {
	/** Original trimmed filename when the user dropped/picked a named file; null for unnamed clipboard pastes. */
	explicitName: string | null;
	mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
	sizeBytes: number;
	/** Called when the composer releases a `blob:` preview URL (remove, clear, or durable settle). */
	onRelease?: () => void;
};

const stagedMetaByUrl = new Map<string, StagedImageMeta>();

/** Prefix used only when persisting a reload-safe uploaded image `digest` chip without inline base64. */
export const STAGED_IMAGE_REF_PREFIX = "artifact:";
const STAGED_IMAGE_REF_RE = /^artifact:([0-9a-f]{32})$/;

export function registerStagedImageMeta(
	url: string,
	meta: StagedImageMeta,
): void {
	stagedMetaByUrl.set(url, meta);
}

export function unregisterStagedImageMeta(url: string): void {
	stagedMetaByUrl.delete(url);
}

/** True when `path` is an active in-memory object URL for a staged image preview. */
export function isStagedImagePreviewUrl(path: string): boolean {
	return path.startsWith("blob:") && stagedMetaByUrl.has(path);
}

/** Original user-supplied filename for a staged `blob:` preview URL, or `null` for unnamed pastes. */
export function stagedImagePreviewName(path: string): string | null {
	return stagedMetaByUrl.get(path)?.explicitName ?? null;
}

/** MIME type recorded for a staged `blob:` preview URL, or `null` when unknown. */
export function stagedImagePreviewMimeType(
	path: string,
): StagedImageMeta["mimeType"] | null {
	return stagedMetaByUrl.get(path)?.mimeType ?? null;
}

/** Byte size recorded for a staged `blob:` preview URL, or `null` when unknown. */
export function stagedImagePreviewSize(path: string): number | null {
	return stagedMetaByUrl.get(path)?.sizeBytes ?? null;
}

/** Release a staged `blob:` preview URL (revoking its object URL and freeing any retained File buffer). */
export function releaseStagedImagePreview(path: string): void {
	if (!path.startsWith("blob:")) return;
	const meta = stagedMetaByUrl.get(path);
	stagedMetaByUrl.delete(path);
	meta?.onRelease?.();
	if (typeof URL?.revokeObjectURL === "function") {
		try {
			URL.revokeObjectURL(path);
		} catch {
			// Best-effort cleanup in non-browser hosts.
		}
	}
}

/** Extract the 32-hex digest from a persisted `artifact:<digest>` image reference path, if matched. */
export function parseStagedImageRefPath(path: string): string | null {
	const match = STAGED_IMAGE_REF_RE.exec(path);
	return match ? match[1] : null;
}
