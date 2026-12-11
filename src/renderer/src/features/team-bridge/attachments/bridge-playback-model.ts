import type { BridgePlaybackMime } from "./attachment-model";

const WAV_FMT = 0x666d7420;
const WAV_DATA = 0x64617461;

function isWave(view: DataView): boolean {
	const end = view.byteLength;
	if (
		end < 44 ||
		view.getUint32(0) !== 0x52494646 || // RIFF
		view.getUint32(4, true) !== end - 8 ||
		view.getUint32(8) !== 0x57415645 // WAVE
	)
		return false;
	let format = false;
	for (let offset = 12; offset + 8 <= end; ) {
		const tag = view.getUint32(offset);
		const size = view.getUint32(offset + 4, true);
		const data = offset + 8;
		const next = data + size + (size & 1);
		if (next > end) return false;
		if (tag === WAV_FMT) {
			if (size < 16) return false;
			const codec = view.getUint16(data, true);
			// The supported WAVE subset is PCM or IEEE float, not a RIFF wrapper
			// for another codec. Chromium checks the remaining audio parameters.
			format = codec === 1 || codec === 3;
		} else if (tag === WAV_DATA) {
			return format && size > 0;
		}
		offset = next;
	}
	return false;
}

const MP3_RATES = [44_100, 48_000, 32_000];
const MP3_V1_BITRATES = [
	0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
];
const MP3_V2_BITRATES = [
	0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160,
];

function mp3Frame(view: DataView, offset: number): number {
	if (offset + 4 > view.byteLength) return 0;
	const prefix = view.getUint8(offset + 1);
	if (view.getUint8(offset) !== 0xff || (prefix & 0xe6) !== 0xe2) return 0;
	// Layer III only; reject reserved MPEG version, sample rate, and bitrate.
	const version = (prefix >> 3) & 3;
	if (version === 1) return 0;
	const info = view.getUint8(offset + 2);
	const sample = MP3_RATES[(info >> 2) & 3];
	const rate = (version === 3 ? MP3_V1_BITRATES : MP3_V2_BITRATES)[info >> 4];
	if (!sample || !rate) return 0;
	const factor = version === 0 ? 288_000 : 144_000;
	return Math.floor((factor * rate) / sample) + ((info >> 1) & 1);
}

function isMp3(view: DataView): boolean {
	if (view.byteLength < 4) return false;
	let start = 0;
	if (view.getUint32(0) >>> 8 === 0x494433) {
		// ID3 is metadata, not an audio signature. Its synchsafe length must
		// land on a real frame boundary rather than on a sync-like cover byte.
		if (view.byteLength < 10) return false;
		const version = view.getUint8(3);
		if (version < 2 || version > 4) return false;
		start = 10;
		let size = 0;
		for (let offset = 6; offset < 10; offset++) {
			const digit = view.getUint8(offset);
			if (digit >= 128) return false;
			size = (size << 7) | digit;
		}
		start += size + (version === 4 && view.getUint8(5) & 0x10 ? 10 : 0);
	}
	const first = mp3Frame(view, start);
	if (!first) return false;
	const next = start + first;
	if (next === view.byteLength) return true;
	const second = mp3Frame(view, next);
	return second > 0 && next + second <= view.byteLength;
}

const MP4_BRANDS = new Set([
	"isom",
	"iso2",
	"iso4",
	"iso5",
	"iso6",
	"mp41",
	"mp42",
	"avc1",
	"dash",
]);

function fourCC(view: DataView, offset: number): string {
	return String.fromCharCode(
		view.getUint8(offset),
		view.getUint8(offset + 1),
		view.getUint8(offset + 2),
		view.getUint8(offset + 3),
	);
}

function isMp4(view: DataView): boolean {
	if (view.byteLength < 24 || fourCC(view, 4) !== "ftyp") return false;
	const header = view.getUint32(0);
	// Limit this to MP4 brands; ISO BMFF by itself could be a HEIF image,
	// QuickTime, M4A or a different format sharing the same ftyp signature.
	if (header < 16 || header % 4 || !MP4_BRANDS.has(fourCC(view, 8)))
		return false;
	let metadata = false;
	let media = false;
	for (let offset = header; offset + 8 <= view.byteLength; ) {
		const size = view.getUint32(offset);
		const tag = fourCC(view, offset + 4);
		const next = size === 0 ? view.byteLength : offset + size;
		if (next < offset + 8 || next > view.byteLength) return false;
		if (tag === "moov" && next > offset + 8) metadata = true;
		if (tag === "mdat" && next > offset + 8) media = true;
		if (next === view.byteLength) return metadata && media;
		offset = next;
	}
	return false;
}

/** EBML IDs keep their marker bit; lengths remove it. An unknown or overly
 * large length never fits the finite EBML header being examined here. */
function ebmlInt(view: DataView, offset: number, end: number, id: boolean) {
	if (offset >= end) return null;
	const first = view.getUint8(offset);
	let marker = 0x80;
	let width = 1;
	while (marker && !(first & marker)) {
		marker >>= 1;
		width++;
	}
	if (!marker || offset + width > end || (id && width > 4)) return null;
	let value = id ? first : first & (marker - 1);
	for (let i = 1; i < width; i++)
		value = value * 256 + view.getUint8(offset + i);
	if (!id && value >= 2 ** (7 * width) - 1) return null;
	return { value, next: offset + width };
}

function isWebm(view: DataView): boolean {
	if (view.byteLength < 14 || view.getUint32(0) !== 0x1a45dfa3) return false;
	const length = ebmlInt(view, 4, view.byteLength, false);
	if (!length) return false;
	const end = length.next + length.value;
	if (end + 5 > view.byteLength || view.getUint32(end) !== 0x18538067)
		return false;
	let webm = false;
	for (let offset = length.next; offset < end; ) {
		const id = ebmlInt(view, offset, end, true);
		if (!id) return false;
		const size = ebmlInt(view, id.next, end, false);
		if (!size || size.next + size.value > end) return false;
		if (id.value === 0x4282) {
			if (webm || size.value !== 4 || fourCC(view, size.next) !== "webm")
				return false;
			webm = true;
		}
		offset = size.next + size.value;
	}
	return webm;
}

/** The name can only select a check, never a blob type. Media remains local
 * and the browser's actual decoder is the final codec/corruption check. */
export function acceptsBridgePlayback(
	bytes: Uint8Array,
	mime: BridgePlaybackMime,
): boolean {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	switch (mime) {
		case "audio/mpeg":
			return isMp3(view);
		case "audio/wav":
			return isWave(view);
		case "video/mp4":
			return isMp4(view);
		case "video/webm":
			return isWebm(view);
	}
}
