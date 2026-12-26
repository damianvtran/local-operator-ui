#!/usr/bin/env node

// pnpm generate-icons — no external checkout or raster source required.
const { mkdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const icnsLib = require("icns-lib");
const sharp = require("sharp");

// Vendored verbatim from local-operator-mobile@b620ad77, design/app-icon/mark.svg
// and ios/icon-light.svg. Keep the warm near-black ink, viewBox and stroke geometry;
// the white, rounded plate and the shadow on the figure are specific to desktop.
const MARK = `
	<g stroke="#211e18" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" fill="none">
		<circle cx="490" cy="355" r="78" stroke-width="35" />
		<circle cx="720" cy="326" r="42" stroke-width="29" />
		<circle cx="368" cy="686" r="41" stroke-width="29" />
		<path d="M370 645 V545 a90 90 0 0 1 90 -90 h60 a78 78 0 0 1 66 44" stroke-width="33" />
		<path d="M590 498 V750" stroke-width="33" />
		<path d="M600 492 C 646 512 686 480 706 400 L 712 378" stroke-width="33" />
	</g>`;

// Optical sizes, not heavier strokes: keep the tiny hand counters near pixel
// centres rather than intersections, without moving the figure off centre.
const SMALL_SCALE = {
	16: 0.74,
	20: 0.74,
	24: 0.8,
	30: 0.72,
	32: 0.72,
	36: 0.66,
	40: 0.66,
};

async function renderIcon(size) {
	// A circle risks a second plate on macOS. Use the legacy 824-on-1024
	// rounded square, with no shadow outside it, and snap edges to pixels.
	const inset = Math.floor(size * (100 / 1024));
	const tile = size - 2 * inset;
	// Centre the ink, not the shadow or the badge. The stroked bounds are
	// x=312.5..776.5 and y=259.5..766.5: the two hands put the ink centre
	// half a source unit left of the viewBox centre (545, 513).
	const mark = tile * (SMALL_SCALE[size] ?? 0.57);
	const y = (size - mark) / 2;
	const x = y + (0.5 * mark) / 520;
	// In the smallest tray slots the cast only muddies the rings. Keep filter
	// compositing in sRGB so a linear round trip doesn't shift the dark ink.
	const filter = size <= 24 ? "none" : "url(#cast)";
	const resolution = Math.max(256, size * 2);
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${resolution}" height="${resolution}" viewBox="0 0 ${size} ${size}">
		<filter id="cast" color-interpolation-filters="sRGB" x="-50%" y="-50%" width="200%" height="200%">
			<feGaussianBlur in="SourceAlpha" stdDeviation="${tile * 0.014}"/>
			<feOffset dy="${tile * 0.018}"/>
			<feComponentTransfer><feFuncA type="linear" slope="0.28"/></feComponentTransfer>
			<feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge>
		</filter>
		<rect x="${inset}" y="${inset}" width="${tile}" height="${tile}" rx="${tile * 0.225}" fill="white"/>
		<g filter="${filter}">
			<svg x="${x}" y="${y}" width="${mark}" height="${mark}" viewBox="285 253 520 520">${MARK}</svg>
		</g>
	</svg>`;
	return sharp(Buffer.from(svg)).resize(size).png().toBuffer();
}

/*
 * The order these chunks are written in is load-bearing, and it is not the order
 * macOS reads them in.
 *
 * ICNS is keyed by chunk type, so AppKit and `iconutil` find the size they want
 * wherever it sits. 1Password's own ICNS reader (its `index.node` carries the
 * parser, the `CFBundleIconFile` lookup and its `Contents/Resources` join) takes
 * the FIRST chunk in the file and draws it in the 128 px slot of its "1Password
 * Access Requested" dialog. With the ascending order this file used to be
 * written in, that first chunk was the 16x16 `icp4`: the dialog rendered a
 * smooth 8x enlargement of it, which is the blurred mark the operator reported.
 * Measured on 1Password 8.12.40 (2026-10-23) with the same bytes reordered: the
 * 16-first file reproduced the blur, the 1024-first file rendered sharp.
 *
 * So write the largest representation first and descend. Every consumer that
 * reads by type is unaffected, and the one that reads by position gets the art
 * at its best. `scripts/icon-identity.test.mjs` pins the first chunk to `ic10`
 * so a future regeneration cannot quietly restore the old order.
 */
// Use the physical pixel count for every 2x slot: e.g. ic12 is 32 pt @2x,
// NOT the legacy icp6 entry, which iconutil exports as 48 pt on macOS.
const ICNS_WRITE_ORDER = {
	ic10: 1024,
	ic09: 512,
	ic14: 512,
	ic08: 256,
	ic13: 256,
	ic07: 128,
	ic12: 64,
	ic05: 32,
	ic11: 32,
	ic04: 16,
};

// macOS renders PNG icp4/icp5 as coloured noise in small Finder icons.
// Follow iconutil: only the 16 and 32 pt 1x slots use straight planar ARGB.
// Each plane is independently run-length encoded: a control byte 0..127
// introduces 1..128 literals, 128..255 repeats the next byte 3..130 times.
async function icnsArgb(png) {
	const rgba = await sharp(png).raw().toBuffer();
	const bytes = [];
	for (const channel of [3, 0, 1, 2]) {
		const plane = rgba.filter((_, index) => index % 4 === channel);
		const repeats = (i) =>
			plane[i] === plane[i + 1] && plane[i] === plane[i + 2];
		let i = 0;
		while (i < plane.length) {
			const start = i++;
			if (repeats(start)) {
				while (i - start < 130 && plane[i] === plane[start]) i++;
				bytes.push(125 + i - start, plane[start]);
			} else {
				while (i < plane.length && i - start < 128 && !repeats(i)) i++;
				bytes.push(i - start - 1, ...plane.subarray(start, i));
			}
		}
	}
	return Buffer.concat([Buffer.from("ARGB"), Buffer.from(bytes)]);
}

// Windows 11 at 100–400%: cover the taskbar's 24 px base as well as the
// title bar/tray (16), Start pins (32) and Explorer previews.
const WINDOWS = [16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 128, 256];
const LINUX = [16, 24, 32, 48, 64, 128, 256, 512, 1024];

// ICO stores a directory of offsets followed by the original RGBA PNGs.
// A byte value of zero in either dimension denotes 256 pixels.
function ico(sizes, images) {
	const header = Buffer.alloc(6 + sizes.length * 16);
	header.writeUInt16LE(1, 2);
	header.writeUInt16LE(sizes.length, 4);
	let offset = header.length;
	const bodies = sizes.map((size, index) => {
		const png = images.get(size);
		const entry = 6 + index * 16;
		header[entry] = header[entry + 1] = size === 256 ? 0 : size;
		header.writeUInt16LE(1, entry + 4);
		header.writeUInt16LE(32, entry + 6);
		header.writeUInt32LE(png.length, entry + 8);
		header.writeUInt32LE(offset, entry + 12);
		offset += png.length;
		return png;
	});
	return Buffer.concat([header, ...bodies]);
}

async function generateIcons() {
	const images = new Map();
	for (const size of new Set([...LINUX, ...WINDOWS])) {
		images.set(size, await renderIcon(size));
	}

	const root = path.join(__dirname, "..");
	const write = (file, data) => writeFileSync(path.join(root, file), data);
	mkdirSync(path.join(root, "build"), { recursive: true });
	// electron-builder's Linux directory reader only recognizes N.png or NxN.png.
	// A prefix silently makes it resample the single icon.png fallback instead.
	for (const size of LINUX) {
		write(`build/${size}x${size}.png`, images.get(size));
	}
	write("build/icon.png", images.get(512));
	write("build/tray-icon.png", images.get(16));
	write("build/tray-icon@2x.png", images.get(32));
	write("build/dock-icon.png", images.get(128));
	write("resources/icon.png", images.get(1024));
	// The 40 CSS px installer logo can occupy 160 physical pixels at 400%.
	write("src/renderer/src/assets/icon.png", images.get(256));
	// Chromium page-favicon-updated sorts icon URLs lexicographically and Local
	// Operator's TabFaviconStore never upscales; native 32x32 first gives native
	// Retina pixels without 48->32 resampling (favicon-32x32.png < favicon-48x48.png
	// < favicon.ico).
	write("src/renderer/src/assets/favicon-32x32.png", images.get(32));
	write("src/renderer/src/assets/favicon-48x48.png", images.get(48));
	write("src/renderer/src/assets/favicon.ico", ico([16, 32, 48], images));
	write("build/icon.ico", ico(WINDOWS, images));
	const chunks = {};
	for (const [type, size] of Object.entries(ICNS_WRITE_ORDER)) {
		const png = images.get(size);
		chunks[type] =
			type === "ic04" || type === "ic05" ? await icnsArgb(png) : png;
	}
	write("build/icon.icns", icnsLib.format(chunks));
}

generateIcons().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
