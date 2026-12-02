import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { COPY_PNG_BYTES } from "./image-copy-fixture.mjs";

const { outputFiles } = await build({
	entryPoints: ["src/main/heif-preview.ts"],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const bundled = `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`;
const { readHeifPreview } = await import(bundled);

async function fixture(t) {
	const dir = await mkdtemp(join(tmpdir(), "heif-preview-test-"));
	const previous = process.env.TMPDIR;
	process.env.TMPDIR = dir;
	t.after(async () => {
		if (previous === undefined) Reflect.deleteProperty(process.env, "TMPDIR");
		else process.env.TMPDIR = previous;
		await rm(dir, { recursive: true, force: true });
	});
	return dir;
}

const cap = 1024 * 1024;
const snapshotPath = /lop-heif-preview-.*[/]source\.heic$/;
const dimensions = (png) => [png.readUInt32BE(16), png.readUInt32BE(20)];

function encodeHeic(input, output) {
	execFileSync("/usr/bin/sips", [
		"-s",
		"format",
		"heic",
		input,
		"--out",
		output,
	]);
}

test("preview reads retain the raw cap and file refusal semantics", async (t) => {
	const dir = await fixture(t);
	const path = join(dir, "bad.HEIC");
	await writeFile(path, "not a HEIF");
	assert.equal((await readHeifPreview(path, "viewer", 1)).code, "too-large");
	assert.equal((await readHeifPreview(dir, "viewer", cap)).code, "not-a-file");
	assert.equal(
		(await readHeifPreview(join(dir, "missing.HEIF"), "viewer", cap)).code,
		"not-found",
	);
	const fallback = await readHeifPreview(path, "viewer", cap);
	assert.equal(fallback.success, true);
	assert.equal(fallback.previewMimeType, undefined);
	assert.equal(Buffer.from(fallback.data).toString(), "not a HEIF");
});

test(
	"genuine HEIC/HEIF gets a PNG derivative without upscaling or changing the original",
	{ skip: process.platform !== "darwin" },
	async (t) => {
		const dir = await fixture(t);
		const control = join(dir, "source.png");
		const heic = join(dir, "original.HEIC");
		const heif = join(dir, "same-name-other-ext.HEIF");
		await writeFile(control, COPY_PNG_BYTES);
		encodeHeic(control, heic);
		const original = await readFile(heic);
		assert.equal(original.toString("latin1", 4, 8), "ftyp");
		await writeFile(heif, original);
		const [small, full] = await Promise.all([
			readHeifPreview(heic, "thumbnail", cap),
			readHeifPreview(heif, "viewer", cap),
		]);
		for (const result of [small, full]) {
			assert.equal(result.success, true);
			assert.equal(result.previewMimeType, "image/png");
			const png = Buffer.from(result.data);
			assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
			assert.deepEqual(dimensions(png), dimensions(COPY_PNG_BYTES));
		}
		assert.deepEqual(await readFile(heic), original);
		assert.deepEqual(await readFile(heif), original);
		const corrupt = join(dir, "truncated.HEIC");
		const headerOnly = original.subarray(0, original.readUInt32BE(0));
		await writeFile(corrupt, headerOnly);
		const failed = await readHeifPreview(corrupt, "viewer", cap);
		assert.equal(failed.previewMimeType, undefined);
		assert.deepEqual(Buffer.from(failed.data), headerOnly);
		assert.deepEqual((await readdir(dir)).sort(), [
			"original.HEIC",
			"same-name-other-ext.HEIF",
			"source.png",
			"truncated.HEIC",
		]);
	},
);

test(
	"genuine detailed HEIC may expand beyond Finder's raw byte limit",
	{ skip: process.platform !== "darwin" },
	async (t) => {
		const dir = await fixture(t);
		const source = join(dir, "texture.ppm");
		const heic = join(dir, "Detailed.HEIC");
		const [width, height] = [4032, 3024];
		// Seeded texture survives lossy encoding but makes the lossless PNG much
		// larger. No checked-in photo or platform-specific exact size is needed.
		const header = Buffer.from(`P6\n${width} ${height}\n255\n`);
		const ppm = Buffer.allocUnsafe(header.length + width * height * 3);
		header.copy(ppm);
		let seed = 1337;
		for (let y = 0, i = header.length; y < height; y++) {
			for (let x = 0; x < width; x++) {
				seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
				const texture = seed >>> 26;
				ppm[i++] = ((x >> 4) + texture) & 255;
				ppm[i++] = ((y >> 4) + texture) & 255;
				ppm[i++] = (((x + y) >> 5) + texture) & 255;
			}
		}
		await writeFile(source, ppm);
		encodeHeic(source, heic);
		const original = await readFile(heic);
		const finderInputCap = 16 * 1024 * 1024;
		assert.equal(original.toString("latin1", 4, 8), "ftyp");
		assert.ok(original.length < finderInputCap);
		const viewer = await readHeifPreview(heic, "viewer", finderInputCap);
		const tile = await readHeifPreview(heic, "thumbnail", finderInputCap);
		assert.equal(viewer.previewMimeType, "image/png");
		assert.ok(viewer.sizeBytes > finderInputCap);
		assert.deepEqual(dimensions(Buffer.from(viewer.data)), [width, height]);
		assert.equal(tile.previewMimeType, "image/png");
		assert.deepEqual(dimensions(Buffer.from(tile.data)), [640, 480]);
		assert.equal(
			(await readHeifPreview(heic, "viewer", original.length - 1)).code,
			"too-large",
		);
		assert.deepEqual(await readFile(heic), original);
		t.diagnostic(
			`HEIC ${original.length} bytes → thumbnail ${tile.sizeBytes}, viewer ${viewer.sizeBytes} bytes`,
		);
	},
);

test(
	"an in-flight HEIF conversion is reaped and its private source removed on quit, exit and timeout",
	{ skip: process.platform !== "darwin" },
	async (t) => {
		const dir = await fixture(t);
		const control = join(dir, "source.png");
		const path = join(dir, "original.HEIC");
		await writeFile(control, COPY_PNG_BYTES);
		encodeHeic(control, path);
		const childModule = join(dir, "preview.mjs");
		await writeFile(childModule, outputFiles[0].contents);
		// Use sips for the real metadata call; substitute only a bounded, real
		// sleeping child at the conversion call so exit cannot race a fast decode.
		const probe = `
			import assert from "node:assert/strict";
			import { readFileSync, writeSync } from "node:fs";
			import { syncBuiltinESMExports } from "node:module";
			import cp from "node:child_process";
			const [mode, path, bundled] = process.argv.slice(1);
			const exec = cp.execFile;
			let previews;
			let drain;
			cp.execFile = (file, args, options, cb) => {
				if (args[0] !== "-s") return exec(file, args, options, cb);
				assert.equal(file, "/usr/bin/sips");
				assert.equal(options.timeout, 10_000);
				assert.equal(options.killSignal, "SIGKILL");
				const input = args.at(-3);
				assert.deepEqual(readFileSync(input), readFileSync(path));
				const child = exec(process.execPath, ["-e", "setTimeout(() => process.exit(77), 2000)"],
					{ ...options, timeout: mode === "timeout" ? 100 : options.timeout }, cb);
				child.once("spawn", () => {
					writeSync(1, JSON.stringify({ pid: child.pid, input }) + "\\n");
					if (mode === "exit") process.exit(0);
					if (mode === "quit") drain = previews.stopHeifPreviews();
				});
				return child;
			};
			syncBuiltinESMExports();
			previews = await import(bundled);
			if (mode === "exit") process.on("exit", previews.stopHeifPreviewsNow);
			const result = await previews.readHeifPreview(path, "viewer", ${cap});
			if (mode === "quit") {
				assert.ok(drain);
				await drain;
			}
			assert.equal(result.previewMimeType, undefined);
			assert.deepEqual(Buffer.from(result.data), readFileSync(path));
		`;
		for (const mode of ["quit", "exit", "timeout"]) {
			const stdout = execFileSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					probe,
					mode,
					path,
					pathToFileURL(childModule).href,
				],
				{
					encoding: "utf8",
					timeout: 5000,
				},
			);
			const { pid, input } = JSON.parse(stdout);
			assert.match(input, snapshotPath);
			await assert.rejects(readFile(input), { code: "ENOENT" });
			// A direct process exit hands the killed child's wait status to launchd.
			// Observe the exact PID disappear, not just a missing source file.
			const gone = () => {
				try {
					process.kill(pid, 0);
					return false;
				} catch (error) {
					assert.equal(error.code, "ESRCH");
					return true;
				}
			};
			for (let i = 0; i < 100 && !gone(); i++) await delay(10);
			assert.ok(gone(), `${mode} must not leave decoder ${pid} running`);
			assert.deepEqual((await readdir(dir)).sort(), [
				"original.HEIC",
				"preview.mjs",
				"source.png",
			]);
			t.diagnostic(`${mode}: decoder gone, no snapshot directory`);
		}
	},
);
