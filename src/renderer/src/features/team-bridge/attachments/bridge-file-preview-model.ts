import type { BridgeRasterMime } from "./attachment-model";

// The generic relay bounds compressed bytes but doesn't screen pixel count.
// Use the desktop's existing 40 MP decode ceiling (agent-avatar/avatar-image.ts)
// before giving the data to Chromium's raster decoder, not after it allocates.
const MAX_PREVIEW_PIXELS = 40_000_000;

function pngDimensions(bytes: DataView): [number, number] | null {
	if (
		bytes.byteLength < 33 ||
		bytes.getUint32(0) !== 0x89504e47 ||
		bytes.getUint32(4) !== 0x0d0a1a0a ||
		bytes.getUint32(8) !== 13 ||
		bytes.getUint32(12) !== 0x49484452 // IHDR, the first PNG chunk
	)
		return null;
	return [bytes.getUint32(16), bytes.getUint32(20)];
}

function jpegDimensions(bytes: DataView): [number, number] | null {
	if (bytes.byteLength < 4 || bytes.getUint16(0) !== 0xffd8) return null;
	// Before scan data, JPEG markers are length-prefixed. Skip metadata by its
	// segment length; bytes resembling a frame inside EXIF are not a header.
	for (let offset = 2; offset < bytes.byteLength; ) {
		if (bytes.getUint8(offset++) !== 0xff) return null;
		while (offset < bytes.byteLength && bytes.getUint8(offset) === 0xff)
			offset++;
		if (offset + 3 > bytes.byteLength) return null;
		const marker = bytes.getUint8(offset++);
		if (marker === 0xda || marker === 0xd9) return null; // SOS or EOI, no frame
		const length = bytes.getUint16(offset);
		if (length < 2 || offset + length > bytes.byteLength) return null;
		if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
			// Baseline, extended sequential and progressive Huffman frames.
			return length >= 8
				? [bytes.getUint16(offset + 5), bytes.getUint16(offset + 3)]
				: null;
		}
		offset += length;
	}
	return null;
}

/** An extension is only a hint. Bytes must match it and fit the decode budget.
 * ImageLightbox's normal image decoder remains the final corruption check. */
export function acceptsBridgeRaster(
	bytes: Uint8Array,
	kind: BridgeRasterMime,
): boolean {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const dimensions =
		kind === "image/png" ? pngDimensions(view) : jpegDimensions(view);
	return (
		dimensions !== null &&
		dimensions[0] > 0 &&
		dimensions[1] > 0 &&
		dimensions[0] * dimensions[1] <= MAX_PREVIEW_PIXELS
	);
}
