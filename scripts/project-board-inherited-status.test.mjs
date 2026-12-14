import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

// The board now uses the model label alone. Exercise the open wire
// vocabulary here and the actual rendered header in projects-card-click;
// no slices of production JSX are extracted for this test.
const bundle = await build({
	stdin: {
		contents: `import { setLocale } from "./src/i18n";
import { projectStatusMeta, milestoneStatusMeta } from "./src/renderer/src/features/projects/project-model";
import { filterOptionLabel } from "./src/renderer/src/features/projects/project-filters";
export { setLocale, projectStatusMeta, milestoneStatusMeta, filterOptionLabel };`,
		resolveDir: process.cwd(),
		loader: "tsx",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	banner: {
		js: `import { createRequire } from "node:module"; const require = createRequire(${JSON.stringify(import.meta.url)});`,
	},
	jsx: "automatic",
	write: false,
	alias: {
		"@shared/i18n": resolve("src/i18n/index.ts"),
		"@shared": resolve("src/renderer/src/shared"),
	},
});
const { setLocale, projectStatusMeta, milestoneStatusMeta, filterOptionLabel } =
	await import(
		`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
	);

const INHERITED = ["__proto__", "constructor", "toString"];
for (const locale of ["en", "fr"]) {
	for (const status of INHERITED) {
		test(`${locale}: a "${status}" column has a literal label and neutral treatment`, () => {
			setLocale(locale);
			assert.deepEqual(projectStatusMeta(status), {
				label: status,
				variant: "neutral",
			});
		});
	}
}

test("known status labels follow the selected locale", () => {
	setLocale("en");
	const english = projectStatusMeta("active").label;
	setLocale("fr");
	assert.notEqual(projectStatusMeta("active").label, english);
});

test("milestone and filter-token labels keep inherited names literal", () => {
	setLocale("en");
	for (const status of INHERITED) {
		assert.deepEqual(milestoneStatusMeta(status), {
			label: status,
			variant: "neutral",
		});
		assert.equal(filterOptionLabel("progress", status), status);
	}
	assert.equal(milestoneStatusMeta("overdue").variant, "warning");
	assert.equal(filterOptionLabel("progress", "stale"), "Stale");
});
