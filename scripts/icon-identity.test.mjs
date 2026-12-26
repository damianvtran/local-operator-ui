import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import sharp from "sharp";
import {
	readPlistString,
	setPlistString,
	stampBundleIcons,
} from "./after-pack.mjs";

/*
 * The identity a macOS dialog sees when it resolves this app's icon.
 *
 * Why this file exists, and why it asserts chunk ORDER rather than "the icon is
 * HD". The bundle already carried every representation from 16 to 1024 px -
 * `iconutil` proved that - and the 1Password CLI-access dialog still drew the
 * mark as a blur. Measured on 1Password 8.12.40 (2026-10-23): its own ICNS
 * reader takes the FIRST chunk in the file and draws it in the dialog's 128 px
 * slot. The file was written ascending, so the first chunk was the 16x16
 * `icp4`, and the dialog showed a smooth 8x enlargement of it. The same bytes
 * reordered with `ic10` (1024) first rendered sharp. macOS reads ICNS by chunk
 * type, so the order is invisible to AppKit and `iconutil` - which is exactly
 * why a future regeneration would restore the old order without any local test
 * or screenshot noticing until a dialog on someone else's screen looked wrong.
 *
 * The helper cases are the other half of "every path that can be attributed":
 * Electron's helper bundles ship with no `CFBundleIconFile` and no icon, so a
 * dialog that resolves a helper has only the generic placeholder to draw.
 * `stampBundleIcons` is exercised against real directories here; the end-to-end
 * proof that electron-builder runs this hook before signing is a packed
 * `--dir` build on the PR, not a unit test.
 */

const REPO = process.cwd();
const ICON_PLIST_ENTRY =
	/<key>CFBundleIconFile<\/key>\s*<string>icon\.icns<\/string>/;
const BUILD_ICON_ERROR = /build\.mac\.icon/;

/** Every chunk in an ICNS, in the order the file carries them. */
function parseIcns(buffer) {
	assert.equal(buffer.subarray(0, 4).toString("latin1"), "icns");
	assert.equal(buffer.readUInt32BE(4), buffer.length);
	const chunks = [];
	let offset = 8;
	while (offset < buffer.length) {
		const type = buffer.subarray(offset, offset + 4).toString("latin1");
		const length = buffer.readUInt32BE(offset + 4);
		assert.ok(length >= 8, `chunk ${type} has length ${length}`);
		chunks.push({
			type,
			length,
			body: buffer.subarray(offset + 8, offset + length),
		});
		offset += length;
	}
	assert.equal(
		offset,
		buffer.length,
		"ICNS chunks do not tile the file exactly",
	);
	return chunks;
}

const LINUX_SIZES = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
const pngPath = (size) => join(REPO, `build/${size}x${size}.png`);

function checkPng(body, size) {
	assert.equal(body.subarray(1, 4).toString("latin1"), "PNG");
	assert.equal(body.readUInt32BE(16), size);
	assert.equal(body.readUInt32BE(20), size);
	assert.equal(body[25], 6, "the rounded tile needs RGBA");
	if (LINUX_SIZES.includes(size)) {
		assert.ok(body.equals(readFileSync(pngPath(size))), `stale ${size}px art`);
	}
}

const tempDirs = [];
function tempDir(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// Finder's 1x thumbnails require planar, run-length encoded ARGB, not a PNG
// with a different chunk name. Decode and compare against the tray pixels.
async function checkArgb(body, size) {
	assert.equal(body.subarray(0, 4).toString("ascii"), "ARGB");
	const rgba = await sharp(pngPath(size)).raw().toBuffer();
	let cursor = 4;
	for (const channel of [3, 0, 1, 2]) {
		const plane = [];
		while (plane.length < size * size) {
			const control = body.readUInt8(cursor++);
			if (control >= 128) {
				plane.push(...Array(control - 125).fill(body.readUInt8(cursor++)));
			} else {
				const end = cursor + control + 1;
				plane.push(...body.subarray(cursor, end));
				cursor = end;
			}
		}
		assert.deepEqual(
			Buffer.from(plane),
			rgba.filter((_, i) => i % 4 === channel),
		);
	}
	assert.equal(cursor, body.length);
}

test("the shipped icns leads with the largest representation and keeps all 1x and 2x slots", async () => {
	const { build } = JSON.parse(
		readFileSync(join(REPO, "package.json"), "utf8"),
	);
	assert.equal(build.mac.icon, "build/icon.icns");
	const chunks = parseIcns(readFileSync(join(REPO, "build/icon.icns")));
	const slots = [
		["ic10", 1024],
		["ic09", 512],
		["ic14", 512],
		["ic08", 256],
		["ic13", 256],
		["ic07", 128],
		["ic12", 64],
		["ic05", 32],
		["ic11", 32],
		["ic04", 16],
	];
	assert.deepEqual(
		chunks.map(({ type }) => type),
		slots.map(([type]) => type),
		"1Password draws the first chunk, so the 1024 px representation must lead",
	);
	for (const [i, { type, body }] of chunks.entries()) {
		const size = slots[i][1];
		if (type === "ic04" || type === "ic05") await checkArgb(body, size);
		else checkPng(body, size);
	}
});

test("electron-builder selects the shipped Linux sizes, not resamples of the fallback", async () => {
	const { build } = JSON.parse(
		readFileSync(join(REPO, "package.json"), "utf8"),
	);
	const require = createRequire(import.meta.url);
	const builder = createRequire(require.resolve("electron-builder"));
	const { convertIcon } = builder("app-builder-lib/out/util/iconConverter.js");
	// icon-NxN.png looks right but is ignored by the directory reader. Check
	// the resolved paths, not just the nominal sizes of its conversion output.
	const { icons } = await convertIcon({
		sources: [build.linux.icon],
		fallbackSources: [],
		roots: [join(REPO, build.directories.buildResources), REPO],
		format: "set",
		outDir: tempDir("lop-linux-icons-"),
	});
	assert.deepEqual(
		icons,
		LINUX_SIZES.map((size) => ({ file: pngPath(size), size })),
	);
	for (const { file, size } of icons) await checkCentered(file, size);
});

// Measure dark ink, not its pale cast or the plate. Allow half a pixel on
// either axis when the antialiased bounding box covers an odd number of pixels.
async function checkCentered(png, size) {
	const data = await sharp(png).raw().toBuffer();
	let left = size;
	let top = size;
	let right = -1;
	let bottom = -1;
	for (let i = 0; i < data.length; i += 4) {
		if (data[i + 3] < 128 || data[i + 1] >= 170) continue;
		const x = (i / 4) % size;
		const y = Math.floor(i / 4 / size);
		left = Math.min(left, x);
		top = Math.min(top, y);
		right = Math.max(right, x);
		bottom = Math.max(bottom, y);
	}
	assert.ok(right > left && bottom > top, `missing ink at ${size}px`);
	assert.ok(
		Math.abs(left + right + 1 - size) <= 1,
		`off-centre x at ${size}px`,
	);
	assert.ok(
		Math.abs(top + bottom + 1 - size) <= 1,
		`off-centre y at ${size}px`,
	);
}

test("Windows and renderer ICO directories address complete native-size PNGs", async () => {
	for (const [file, sizes] of [
		[
			"build/icon.ico",
			[16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 128, 256],
		],
		["src/renderer/src/assets/favicon.ico", [16, 32, 48]],
	]) {
		const ico = readFileSync(join(REPO, file));
		assert.equal(ico.readUInt32LE(0), 0x10000, file);
		assert.equal(ico.readUInt16LE(4), sizes.length, file);
		let offset = 6 + sizes.length * 16;
		for (const [index, size] of sizes.entries()) {
			const entry = 6 + 16 * index;
			assert.equal(ico[entry] || 256, size);
			assert.equal(ico[entry + 1] || 256, size);
			assert.equal(ico.readUInt16LE(entry + 4), 1);
			assert.equal(ico.readUInt16LE(entry + 6), 32);
			assert.equal(ico.readUInt32LE(entry + 12), offset);
			const end = offset + ico.readUInt32LE(entry + 8);
			const png = ico.subarray(offset, end);
			checkPng(png, size);
			if (!LINUX_SIZES.includes(size)) await checkCentered(png, size);
			offset = end;
		}
		assert.equal(offset, ico.length);
	}
});

test("npm and app.asar ship the PNG loaded by the main process", () => {
	// electron-vite retains a path relative to out/main, not the PNG bytes.
	// Without the file, the Dock override loads an empty image even with a valid ICNS.
	const asset = "resources/icon.png";
	const main = readFileSync(join(REPO, "src/main/index.ts"), "utf8");
	assert.ok(main.includes(`from "../../${asset}?asset"`));
	const { files, build } = JSON.parse(
		readFileSync(join(REPO, "package.json"), "utf8"),
	);
	assert.ok(files.includes(asset), `npm files must include ${asset}`);
	assert.ok(build.files.includes(asset), `build.files must include ${asset}`);
});

test("the runtime Dock, tray, installer and fallback reuse the matching launcher art", () => {
	for (const [file, size] of [
		["resources/icon.png", 1024],
		["build/icon.png", 512],
		["build/dock-icon.png", 128],
		["build/tray-icon.png", 16],
		["build/tray-icon@2x.png", 32],
		["src/renderer/src/assets/icon.png", 256],
		["src/renderer/src/assets/favicon-32x32.png", 32],
		["src/renderer/src/assets/favicon-48x48.png", 48],
	]) {
		checkPng(readFileSync(join(REPO, file)), size);
	}
});

const LINK_TAG_RE = /<link\b[^>]*>/g;
const LINK_ATTR_RE = /([a-zA-Z-]+)\s*=\s*"([^"]*)"/g;
const CSP_META_RE = /<meta\b[^>]*http-equiv="Content-Security-Policy"[^>]*>/;
const WHITESPACE_RE = /\s+/;
const CSP_IMG_SRC_RE = /img-src\s+([^;"]*)/;

function parseLinkTags(html) {
	return [...html.matchAll(LINK_TAG_RE)].map(([tag]) => {
		const attrs = {};
		for (const m of tag.matchAll(LINK_ATTR_RE)) {
			attrs[m[1].toLowerCase()] = m[2];
		}
		return attrs;
	});
}

test("renderer and installer declare native 32px-first favicon links in candidate order", () => {
	const expected = [
		{
			href: "./src/assets/favicon-32x32.png",
			type: "image/png",
			sizes: "32x32",
		},
		{
			href: "./src/assets/favicon-48x48.png",
			type: "image/png",
			sizes: "48x48",
		},
		{
			href: "./src/assets/favicon.ico",
			type: "image/x-icon",
			sizes: "16x16 32x32 48x48",
		},
	];

	for (const page of [
		"src/renderer/index.html",
		"src/renderer/installer.html",
	]) {
		const html = readFileSync(join(REPO, page), "utf8");
		const links = parseLinkTags(html);
		const iconLinks = links.filter((attrs) =>
			(attrs.rel ?? "").toLowerCase().split(WHITESPACE_RE).includes("icon"),
		);

		assert.deepEqual(
			iconLinks.map(({ href, type, sizes }) => ({ href, type, sizes })),
			expected,
			`${page} must declare exact 32px PNG, 48px PNG, ICO favicon links in order`,
		);

		for (const link of iconLinks) {
			assert.ok(link.type, `icon link missing type in ${page}: ${link.href}`);
			assert.ok(link.sizes, `icon link missing sizes in ${page}: ${link.href}`);
			// A standalone favicon-16x16.png URL sorts before favicon-32x32.png
			// lexicographically, so TabFaviconStore would pick 16 px art on tabs.
			assert.notEqual(
				link.sizes.trim(),
				"16x16",
				`standalone 16x16 icon link in ${page}: ${link.href}`,
			);
		}

		// Chromium's page-favicon-updated sorts icon URLs lexicographically by URL
		// string, not by link order, and TabFaviconStore takes the first candidate
		// it can decode without upscaling. `-` (0x2d) sorts before `.` (0x2e), so
		// favicon-32x32.png leads both favicon-48x48.png and favicon.ico.
		const base = new URL("file:///app/out/renderer/index.html");
		const sorted = iconLinks
			.map((link) => new URL(link.href, base).href)
			.sort();
		assert.equal(
			new URL(sorted[0]).pathname.split("/").pop(),
			"favicon-32x32.png",
			`${page} lexicographic favicon candidate order: ${sorted.join(", ")}`,
		);

		// Bundled favicons load from the document's own origin under file:// or
		// the packaged origin, so img-src must admit 'self'.
		const cspTag = html.match(CSP_META_RE)?.[0] ?? "";
		const imgSrc = cspTag.match(CSP_IMG_SRC_RE)?.[1] ?? "";
		assert.ok(
			imgSrc.split(WHITESPACE_RE).includes("'self'"),
			`${page} CSP img-src must permit bundled 'self' favicons (got: ${imgSrc})`,
		);
	}
});

test("the mark sits on white with a soft cast, not in a disc, and keeps its 16 px counters", async () => {
	const master = await sharp(pngPath(1024)).raw().toBuffer();
	const pixel = (x, y) => {
		const offset = 4 * (y * 1024 + x);
		return [...master.subarray(offset, offset + 4)];
	};
	assert.equal(pixel(100, 100)[3], 0, "transparent rounded corner");
	assert.equal(pixel(512, 99)[3], 0, "no outer shadow");
	assert.deepEqual(pixel(512, 100), [255, 255, 255, 255]);
	assert.deepEqual(pixel(462, 375), [255, 255, 255, 255], "open head");
	assert.deepEqual(pixel(553, 700), [33, 30, 24, 255], "mobile ink");
	// Follow the cast below the vertical stroke back to the white plate.
	const [near, far, white] = [745, 760, 785].map((y) => pixel(553, y)[1]);
	assert.ok(near > 190 && near < far && far < white && white === 255);

	const tray = await sharp(pngPath(16)).raw().toBuffer();
	const light = (x, y) => tray[(y * 16 + x) * 4 + 1];
	for (const [x, y] of [
		[11, 4],
		[4, 11],
	]) {
		assert.ok(light(x, y) > 170, `open hand at ${x},${y}`);
		assert.ok(light(x - 1, y) < 150 && light(x + 1, y) < 150, "dark rim");
	}
	assert.ok(light(7, 4) > 190 && light(7, 3) < 150, "open head");
});

test("every nested helper bundle is stamped with the app's icon", () => {
	const out = tempDir("lop-icon-afterpack-");
	const app = join(out, "Local Operator.app");
	const resources = join(app, "Contents", "Resources");
	const frameworks = join(app, "Contents", "Frameworks");
	mkdirSync(resources, { recursive: true });
	mkdirSync(frameworks, { recursive: true });
	const mainIcon = Buffer.from("main app icon bytes");
	writeFileSync(join(resources, "icon.icns"), mainIcon);
	writeFileSync(
		join(app, "Contents", "Info.plist"),
		plist("<key>CFBundleIconFile</key><string>icon.icns</string>"),
	);

	const noIcon = join(frameworks, "Local Operator Helper.app");
	const staleIcon = join(frameworks, "Local Operator Helper (Renderer).app");
	for (const bundle of [noIcon, staleIcon]) {
		mkdirSync(join(bundle, "Contents", "Resources"), { recursive: true });
	}
	writeFileSync(
		join(noIcon, "Contents", "Info.plist"),
		plist("<key>CFBundleName</key><string>Electron Helper</string>"),
	);
	writeFileSync(
		join(staleIcon, "Contents", "Info.plist"),
		plist(
			"<key>CFBundleName</key><string>Electron Helper (Renderer)</string><key>CFBundleIconFile</key><string>electron.icns</string>",
		),
	);
	// A file inside Frameworks that is not a bundle must be left alone.
	writeFileSync(join(frameworks, "notes.txt"), "not a bundle");

	const result = stampBundleIcons({
		appOutDir: out,
		productFilename: "Local Operator",
		platform: "darwin",
	});

	assert.deepEqual(result.stamped.sort(), [
		"Local Operator Helper (Renderer).app",
		"Local Operator Helper.app",
	]);
	for (const bundle of [noIcon, staleIcon]) {
		assert.deepEqual(
			readFileSync(join(bundle, "Contents", "Resources", "icon.icns")),
			mainIcon,
		);
		const plistText = readFileSync(
			join(bundle, "Contents", "Info.plist"),
			"utf8",
		);
		assert.match(plistText, ICON_PLIST_ENTRY);
		assert.equal(
			plistText.match(/<key>CFBundleIconFile<\/key>/g)?.length,
			1,
			"a stale CFBundleIconFile must be replaced, not duplicated",
		);
	}
	assert.ok(!existsSync(join(frameworks, "notes.txt", "Contents")));
});

test("the stamping refuses a bundle whose main icon is not the one it copies", () => {
	const out = tempDir("lop-icon-afterpack-bad-");
	const app = join(out, "Local Operator.app");
	mkdirSync(join(app, "Contents", "Resources"), { recursive: true });
	writeFileSync(
		join(app, "Contents", "Info.plist"),
		plist("<key>CFBundleIconFile</key><string>icon.icns</string>"),
	);
	assert.throws(
		() =>
			stampBundleIcons({
				appOutDir: out,
				productFilename: "Local Operator",
				platform: "darwin",
			}),
		BUILD_ICON_ERROR,
	);
});

test("a plist value is written literally, including a dollar sign", () => {
	// `String.prototype.replace` treats `$&`, `$\`` and friends in a replacement
	// STRING as tokens. A function replacer keeps the value literal, so an icon
	// name that ever contains `$` cannot corrupt the plist.
	const absent = setPlistString(
		plist("<key>CFBundleName</key><string>Electron Helper</string>"),
		"CFBundleIconFile",
		"icon$&.icns",
	);
	assert.equal(readPlistString(absent, "CFBundleIconFile"), "icon$&.icns");
	assert.match(absent, /<string>icon\$&amp;\.icns<\/string>/);

	const present = setPlistString(
		plist("<key>CFBundleIconFile</key><string>old.icns</string>"),
		"CFBundleIconFile",
		"a$`b.icns",
	);
	assert.equal(readPlistString(present, "CFBundleIconFile"), "a$`b.icns");
});

test("a binary plist is refused rather than silently left unstamped", () => {
	const out = tempDir("lop-icon-afterpack-binary-");
	const app = join(out, "Local Operator.app");
	mkdirSync(join(app, "Contents", "Resources"), { recursive: true });
	mkdirSync(join(app, "Contents", "Frameworks"), { recursive: true });
	writeFileSync(join(app, "Contents", "Resources", "icon.icns"), "icon");
	writeFileSync(
		join(app, "Contents", "Info.plist"),
		"bplist00not-an-xml-plist",
	);
	assert.throws(
		() =>
			stampBundleIcons({
				appOutDir: out,
				productFilename: "Local Operator",
				platform: "darwin",
			}),
		/binary property list/,
	);
});

test("a bundle with no helper bundles is refused rather than reported clean", () => {
	const out = tempDir("lop-icon-afterpack-empty-");
	const app = join(out, "Local Operator.app");
	mkdirSync(join(app, "Contents", "Resources"), { recursive: true });
	mkdirSync(join(app, "Contents", "Frameworks"), { recursive: true });
	writeFileSync(join(app, "Contents", "Resources", "icon.icns"), "icon");
	writeFileSync(
		join(app, "Contents", "Info.plist"),
		plist("<key>CFBundleIconFile</key><string>icon.icns</string>"),
	);
	assert.throws(
		() =>
			stampBundleIcons({
				appOutDir: out,
				productFilename: "Local Operator",
				platform: "darwin",
			}),
		/No nested helper/,
	);
});

test("non-macOS builds are left alone", () => {
	assert.deepEqual(
		stampBundleIcons({
			appOutDir: "/nonexistent",
			productFilename: "Local Operator",
			platform: "win32",
		}),
		{ stamped: [] },
	);
});

function plist(entries) {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${entries}</dict></plist>
`;
}
