const HEIF_PATH = /\.hei[cf]$/i;

export type HeifPreviewSize = "thumbnail" | "viewer";

/** Keep native preview opt-in separate from image classification and raw reads. */
export function isHeifPath(path: string): boolean {
	return HEIF_PATH.test(path);
}
