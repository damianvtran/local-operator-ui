import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { hubArt } from "../src/renderer/src/features/agent-hub/components/hub-art.ts";

const art = (name) =>
	new URL(
		`../src/renderer/src/features/agent-hub/art/${name}.webp`,
		import.meta.url,
	).href;

test("team illustrations resolve to stacked alpha masks, sharing the finance skill's art", async () => {
	for (const name of [
		"presentations",
		"financial-analysis",
		"market-research",
		"marketing",
		"business-operations",
		"product-design",
	]) {
		const url = hubArt("team", name);
		assert.equal(url, art(name));
		// HubIllustration colours the two square halves independently at render time.
		const { data, info } = await sharp(fileURLToPath(url))
			.extractChannel("alpha")
			.raw()
			.toBuffer({ resolveWithObject: true });
		assert.equal(info.height, 2 * info.width, name);
		const half = info.width ** 2;
		for (const mask of [data.subarray(0, half), data.subarray(half)]) {
			assert.ok(mask.includes(0) && mask.some(Boolean), name);
		}
	}
	assert.equal(
		hubArt("skill", "financial-analysis"),
		art("financial-analysis"),
	);
});

test("only exact team names opt in; other scopes keep category and default art", () => {
	assert.equal(hubArt("team", "Marketing"), art("briefcase"));
	assert.equal(hubArt("team", "unknown"), art("briefcase"));
	assert.equal(hubArt("skill", "marketing"), art("skill-authoring"));
	assert.equal(hubArt("agent", "marketing", "marketing"), art("megaphone"));
});
