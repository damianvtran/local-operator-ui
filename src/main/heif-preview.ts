import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ReadFileBytesResponse } from "../shared/desktop-contract";
import type { HeifPreviewSize } from "../shared/heif-preview";

const exec = promisify(execFile);
const PIXEL_WIDTH = /pixelWidth:\s*(\d+)/;
const PIXEL_HEIGHT = /pixelHeight:\s*(\d+)/;
// Finder already runs four decodes at a time. Apply the same concurrency
// ceiling across chat/viewer requests, before allocating an input buffer.
const MAX_ACTIVE = 4;
let active = 0;
const pending: Array<() => void> = [];

const EDGE: Record<HeifPreviewSize, number> = { thumbnail: 640, viewer: 4096 };
const HEIF_BRANDS = new Set([
	"mif1",
	"msf1",
	"heic",
	"heix",
	"hevc",
	"hevx",
	"heim",
	"heis",
	"hevm",
	"hevs",
]);

// Do not feed other native image codecs just because a path ends in .HEIC.
function hasHeifBrand(bytes: Buffer): boolean {
	if (bytes.length < 16 || bytes.toString("latin1", 4, 8) !== "ftyp")
		return false;
	const end = bytes.readUInt32BE(0);
	if (end < 16 || end > bytes.length) return false;
	if (HEIF_BRANDS.has(bytes.toString("latin1", 8, 12))) return true;
	for (let i = 16; i + 4 <= end; i += 4) {
		if (HEIF_BRANDS.has(bytes.toString("latin1", i, i + 4))) return true;
	}
	return false;
}

/** The native codec only sees our snapshot; it cannot reopen an agent path. */
async function decode(bytes: Buffer, size: HeifPreviewSize, cap: number) {
	if (!hasHeifBrand(bytes)) return null;
	const dir = await mkdtemp(join(tmpdir(), "lop-heif-preview-"));
	try {
		const input = join(dir, "source.heic");
		const output = join(dir, "preview.png");
		await writeFile(input, bytes);
		// Small fixtures finished under two seconds even with concurrent work;
		// allow headroom for phone originals but kill a stuck native decoder.
		const run = (args: string[]) =>
			exec("/usr/bin/sips", args, { timeout: 10_000, killSignal: "SIGKILL" });
		const { stdout } = await run([
			"-g",
			"pixelWidth",
			"-g",
			"pixelHeight",
			input,
		]);
		const width = Number(PIXEL_WIDTH.exec(stdout)?.[1]);
		const height = Number(PIXEL_HEIGHT.exec(stdout)?.[1]);
		if (!(width > 0 && height > 0)) return null;
		const edge = EDGE[size];
		// sips -Z also UPSCALES. Preserve smaller originals and use PNG so
		// HEIF transparency is not flattened into a JPEG background.
		const resize = Math.max(width, height) > edge ? ["-Z", String(edge)] : [];
		await run(["-s", "format", "png", ...resize, input, "--out", output]);
		const info = await stat(output);
		if (info.size === 0 || info.size > cap) return null;
		return await readFile(output);
	} catch {
		return null;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** Only invoked by main's guarded preview branch on macOS. */
export async function readHeifPreview(
	path: string,
	size: HeifPreviewSize,
	cap: number,
): Promise<ReadFileBytesResponse> {
	if (active >= MAX_ACTIVE)
		await new Promise<void>((resolve) => pending.push(resolve));
	else active++;
	try {
		const info = await stat(path).catch((error) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
		if (!info)
			return { success: false, code: "not-found", error: `No file at ${path}` };
		if (!info.isFile())
			return {
				success: false,
				code: "not-a-file",
				error: `${path} is not a regular file`,
			};
		if (info.size > cap)
			return {
				success: false,
				code: "too-large",
				sizeBytes: info.size,
				error: `${path} is ${info.size} bytes, over the ${cap}-byte preview cap`,
			};
		// Validate the actual descriptor too. O_NONBLOCK avoids a FIFO hanging
		// the preview if the path is replaced after stat; one extra byte detects
		// growth without an uncapped read or reopening the path for the codec.
		const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
		let bytes: Buffer;
		try {
			const opened = await file.stat();
			if (!opened.isFile() || opened.size !== info.size)
				throw new Error(`${path} changed while opening the preview`);
			const buffer = Buffer.allocUnsafe(info.size + 1);
			let offset = 0;
			while (offset < buffer.length) {
				const { bytesRead } = await file.read(
					buffer,
					offset,
					buffer.length - offset,
					offset,
				);
				if (!bytesRead) break;
				offset += bytesRead;
			}
			if (offset !== info.size)
				throw new Error(`${path} changed while reading the preview`);
			bytes = buffer.subarray(0, offset);
		} finally {
			await file.close();
		}
		const png = await decode(bytes, size, cap);
		const data = png ?? bytes;
		// Preserve the existing decode-failed UI and its original-file actions.
		// The MIME is attached only to a successful derivative, never the source.
		return {
			success: true,
			data: new Uint8Array(data),
			sizeBytes: data.length,
			...(png ? { previewMimeType: "image/png" } : {}),
		};
	} finally {
		const next = pending.shift();
		if (next) next();
		else active--;
	}
}
