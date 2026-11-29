import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { COPY_PNG_BYTES } from "./image-copy-fixture.mjs";

const { outputFiles } = await build({
	entryPoints: ["src/main/heif-preview.ts"],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const { readHeifPreview } = await import(
	`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);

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
const dimensions = (png) => [png.readUInt32BE(16), png.readUInt32BE(20)];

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
		execFileSync("/usr/bin/sips", [
			"-s",
			"format",
			"heic",
			control,
			"--out",
			heic,
		]);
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
