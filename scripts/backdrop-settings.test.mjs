import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const INVALID_HEADER = /signature/;
const UNSUPPORTED = /unsupported/;
const CHANGED = /background changed/;
const bundle = await build({
	entryPoints: ["./src/renderer/src/shared/store/backdrops.ts"],
	bundle: true,
	write: false,
	format: "esm",
	platform: "node",
});
const {
	updateBackdrops,
	visibilityChanges,
	checkBackdropHeader,
	validateBackdropFile,
	MAX_BACKDROP_BYTES,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const texture = {
	source: { kind: "media", id: "pattern", type: "image", fit: "tile" },
	opacity: 30,
};
const scene = {
	source: { kind: "media", id: "mountains", type: "video", fit: "cover" },
	opacity: 17,
};
test("Both changes only the two chat screens; changing visibility or splitting keeps shared media until its last use", () => {
	const original = { sidebar: texture };
	const shared = updateBackdrops(original, "both", scene);
	assert.deepEqual(shared, {
		settings: { sidebar: texture, newChat: scene, chat: scene },
		removed: [],
	});
	assert.deepEqual(original, { sidebar: texture });
	const quiet = updateBackdrops(shared.settings, "chat", {
		...scene,
		opacity: 0,
	});
	assert.equal(quiet.settings.newChat.opacity, 17);
	assert.equal(quiet.settings.chat.opacity, 0);
	assert.deepEqual(quiet.removed, []);
	const split = updateBackdrops(quiet.settings, "newChat", null);
	assert.deepEqual(split.removed, []);
	const off = updateBackdrops(split.settings, "chat", {
		source: { kind: "none" },
		opacity: 100,
	});
	assert.deepEqual(off.removed, ["mountains"]);
	assert.deepEqual(updateBackdrops(off.settings, "both", null), {
		settings: original,
		removed: [],
	});
	assert.deepEqual(updateBackdrops(original, "sidebar", null), {
		settings: {},
		removed: ["pattern"],
	});
});

test("reviewed visibility preserves each source, calibrates per target, and rejects stale edits", () => {
	const preview = (settings, change) =>
		visibilityChanges(settings, "tron", {
			mode: "visibility",
			target: "both",
			...change,
		});
	const current = { sidebar: scene, newChat: texture };
	const changes = preview(current, { delta: -20 });
	assert.deepEqual(
		changes.map((item) => item.to.opacity),
		[10, 0],
	);
	const updated = updateBackdrops(current, "both", { changes });
	assert.deepEqual(updated.settings.newChat, { ...texture, opacity: 10 });
	assert.deepEqual(updated.settings.chat, {
		source: { kind: "theme" },
		opacity: 0,
	});
	assert.deepEqual(updated.removed, []);
	assert.throws(
		() => updateBackdrops({ ...current, newChat: scene }, "both", { changes }),
		CHANGED,
	);
	assert.deepEqual(
		preview({}, { delta: 40 }).map((item) => item.to.opacity),
		[100, 57],
	);
	const custom = {
		source: { kind: "effect", effect: { type: "stars", speed: 0.3 } },
		opacity: 25,
	};
	const off = preview({ chat: custom }, { opacity: 0 });
	assert.equal(off[1].value.source, custom.source);
	assert.equal(off[1].to.opacity, 0);
	const reset = preview(updated.settings, { reset: true });
	assert.deepEqual(
		reset.map((item) => item.to.opacity),
		[76, 17],
	);
	assert.deepEqual(
		updateBackdrops(updated.settings, "both", { changes: reset }),
		{ settings: { sidebar: scene }, removed: ["pattern"] },
	);
});

test("Saved settings cannot carry URLs or out-of-range media intensity", () => {
	assert.throws(() => updateBackdrops({}, "chat", { ...scene, opacity: 101 }));
	assert.throws(() =>
		updateBackdrops({}, "chat", {
			...texture,
			source: { ...texture.source, id: "file:///secret" },
		}),
	);
});

test("All six self-contained formats require actual matching bytes before codec probing", async () => {
	for (const [type, signature] of [
		["image/gif", "GIF89a"],
		["image/jpeg", "\xff\xd8\xff"],
		["image/png", "\x89PNG\r\n\x1a\n"],
		["image/webp", "RIFF\x00\x00\x00\x00WEBP"],
		["video/mp4", "\x00\x00\x00\x20ftyp"],
		["video/webm", "\x1a\x45\xdf\xa3"],
	]) {
		const file = new Blob([Buffer.from(signature, "latin1")], { type });
		assert.equal(await checkBackdropHeader(file), type.split("/")[0]);
		await assert.rejects(
			validateBackdropFile(new Blob(["<svg/>"], { type })),
			INVALID_HEADER,
		);
	}
	await assert.rejects(
		checkBackdropHeader(new Blob(["GIF89a"], { type: "image/svg+xml" })),
	);
	await assert.rejects(
		checkBackdropHeader({ size: MAX_BACKDROP_BYTES + 1, type: "image/png" }),
		UNSUPPORTED,
	);
	await assert.rejects(
		checkBackdropHeader(new Blob([], { type: "image/jpeg" })),
		UNSUPPORTED,
	);
});
