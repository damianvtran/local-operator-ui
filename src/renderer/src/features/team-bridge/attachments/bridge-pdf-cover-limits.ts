import { MAX_EAGER_READ_BYTES } from "../../chat/utils/preview-byte-limit";

// Automatic reads use the existing eager preview allowance. A reader can
// explicitly preview a larger PDF up to Team Bridge's established image
// transport ceiling (TEAM_BRIDGE_ATTACHMENT_MAX_BYTES in desktop-media.ts),
// not the 25 MiB opaque Save allowance.
export const PDF_COVER_EAGER_MAX_BYTES = MAX_EAGER_READ_BYTES;
export const PDF_COVER_MAX_BYTES = 5 * 1024 * 1024;
// The widest regular attachment group is 400 CSS px; the cover is smaller.
export const PDF_COVER_MAX_SIDE = 400;
// PDF 1.7's normal page limit in points (200 inches). Large-format pages using
// UserUnit don't belong in an automatic thumbnail, even though Save still works.
const MAX_PAGE_POINTS = 14_400;
// At most 16 MiB of RGBA per decoded image or intermediate canvas. This is a
// per-image bound, not a promise about the PDF parser's total heap.
export const PDF_COVER_MAX_PIXELS = 2048 ** 2;
export const PDF_COVER_MAX_RGBA_BYTES = 4 * PDF_COVER_MAX_PIXELS;

export function hasPdfCoverHeader(
	bytes: Uint8Array,
	maxBytes = PDF_COVER_MAX_BYTES,
): boolean {
	return (
		bytes.byteLength <= maxBytes &&
		// Do not scan arbitrary prefixes or let the name decide what is parsed.
		bytes[0] === 0x25 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x44 &&
		bytes[3] === 0x46 &&
		bytes[4] === 0x2d
	);
}

export function pdfCoverScale(width: number, height: number): number | null {
	if (
		!Number.isFinite(width) ||
		!Number.isFinite(height) ||
		width < 1 ||
		height < 1 ||
		width > MAX_PAGE_POINTS ||
		height > MAX_PAGE_POINTS
	)
		return null;
	return Math.min(1, PDF_COVER_MAX_SIDE / Math.max(width, height));
}
