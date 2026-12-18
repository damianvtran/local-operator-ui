/**
 * The trusted provider-login host must stay OUT of the graph of the surfaces that
 * older suites bundle.
 *
 * WHY THIS TEST EXISTS. The first cut of the card imported its adapter from
 * `inline-ui-host.tsx` and imported the adapter's resolver from
 * `provider-grid.tsx` / `provider-detail.tsx`. The adapter reaches
 * `@assets/plugin-logos` (65 brand PNGs), the plugin directory and the
 * integrations controller, so every bundle of `CanonicalTranscript`,
 * `ProviderGrid` or `ProviderDetail` grew by that whole stack. Production lost
 * its code-splitting (the app lazy-loads the plugin routes for exactly this
 * reason) and each suite whose esbuild config has no `@assets` alias or image
 * loader went red: chat-ui-perf-pass ("No loader is configured for .png"),
 * backend-error-surfaces, provider-grid-pin, provider-detail-remount and
 * provider-key-mask ("Could not resolve @assets/plugin-logos"). A build that
 * merely succeeds is not the guard, because a config with the alias and loader
 * would hide the regression; the GRAPH is. So this bundles the three surfaces the
 * way the narrowest older suites do (an `@features` / `@shared` alias, no
 * `@assets`, no image loader) and asserts the esbuild metafile.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const ROOT = process.cwd();
const SRC = "src/renderer/src";

const ENTRIES = {
	CanonicalTranscript: `${SRC}/features/chat/canonical/canonical-transcript.tsx`,
	ProviderGrid: `${SRC}/features/providers/provider-grid.tsx`,
	ProviderDetail: `${SRC}/features/providers/provider-detail.tsx`,
};

/** A directory (trailing slash) or an exact file no entry may reach. */
const FORBIDDEN = [
	`${SRC}/assets/plugin-logos/`,
	`${SRC}/features/plugins/`,
	`${SRC}/features/settings/components/integrations/`,
	`${SRC}/features/chat/canonical/inline-provider-login-host.tsx`,
	`${SRC}/features/chat/canonical/inline-provider-login-host-lazy.tsx`,
	`${SRC}/features/chat/canonical/inline-provider-login-model.ts`,
];

const CSS_FILE = /\.css$/;
const ASSETS_SPECIFIER = /^@assets(\/|$)/;

const emptyCss = {
	name: "empty-css",
	setup(b) {
		b.onLoad({ filter: CSS_FILE }, () => ({ contents: "", loader: "js" }));
	},
};

/*
 * A config with no `@assets` alias must FAIL on an `@assets/...` import, as the
 * older suites do (they bundle node_modules, so esbuild reports "Could not
 * resolve"). With `packages: "external"` esbuild would instead read the scoped
 * specifier as a package and silently externalize it, which would let the very
 * regression this guards through.
 */
const noAssetsAlias = {
	name: "no-assets-alias",
	setup(b) {
		b.onResolve({ filter: ASSETS_SPECIFIER }, (args) => ({
			errors: [
				{
					text: `Could not resolve "${args.path}" (this config has no @assets alias)`,
				},
			],
		}));
	},
};

/** `strict` is the narrowest older-suite config; the permissive one lets the host build. */
function bundle(entry, { strict }) {
	return build({
		entryPoints: [`${ROOT}/${entry}`],
		bundle: true,
		write: false,
		metafile: true,
		format: "esm",
		platform: "node",
		packages: "external",
		jsx: "automatic",
		logLevel: "silent",
		alias: strict
			? {
					"@features": `${ROOT}/${SRC}/features`,
					"@shared": `${ROOT}/${SRC}/shared`,
				}
			: {
					"@features": `${ROOT}/${SRC}/features`,
					"@shared": `${ROOT}/${SRC}/shared`,
					"@assets": `${ROOT}/${SRC}/assets`,
				},
		loader: strict ? {} : { ".png": "dataurl", ".svg": "text" },
		plugins: strict ? [noAssetsAlias, emptyCss] : [emptyCss],
		define: { "import.meta.env": "{}", "import.meta.env.DEV": "false" },
	});
}

const reached = (result) => Object.keys(result.metafile.inputs);
const offending = (inputs) =>
	inputs.filter((path) =>
		FORBIDDEN.some((rule) =>
			rule.endsWith("/") ? path.startsWith(rule) : path === rule,
		),
	);

test("transcript, provider grid and provider detail bundle with no @assets alias, no image loader and no plugin stack", async () => {
	for (const [name, entry] of Object.entries(ENTRIES)) {
		// A build error here is the regression itself, so let it surface unwrapped.
		const result = await bundle(entry, { strict: true });
		const inputs = reached(result);
		assert.deepEqual(
			offending(inputs),
			[],
			`${name} must not reach the plugin stack, the brand artwork or the trusted host`,
		);
		assert.ok(inputs.length > 100, `${name} bundled a real graph`);
	}
});

test("the provider surfaces reach the light resolver and the transcript reaches only the injection seam", async () => {
	const grid = reached(await bundle(ENTRIES.ProviderGrid, { strict: true }));
	const detail = reached(
		await bundle(ENTRIES.ProviderDetail, { strict: true }),
	);
	const transcript = reached(
		await bundle(ENTRIES.CanonicalTranscript, { strict: true }),
	);
	const census = `${SRC}/features/chat/canonical/inline-provider-login-census.ts`;
	const seam = `${SRC}/features/chat/canonical/inline-provider-login-host-context.tsx`;
	assert.ok(grid.includes(census), "the grid re-resolves through the census");
	assert.ok(detail.includes(census), "the detail panel re-resolves through it");
	assert.ok(
		transcript.includes(seam),
		"the transcript renders the card through the injected host seam",
	);
});

test("the matcher is not vacuous: the host itself does reach the forbidden stack", async () => {
	const host = reached(
		await bundle(
			`${SRC}/features/chat/canonical/inline-provider-login-host.tsx`,
			{
				strict: false,
			},
		),
	);
	const hits = offending(host);
	assert.ok(
		hits.some((path) => path.startsWith(`${SRC}/assets/plugin-logos/`)),
		"the host reaches the brand artwork",
	);
	assert.ok(
		hits.some((path) => path.startsWith(`${SRC}/features/plugins/`)),
		"the host reaches the plugin directory",
	);
	assert.ok(
		hits.some((path) =>
			path.startsWith(`${SRC}/features/settings/components/integrations/`),
		),
		"the host reaches the integrations controller",
	);
});
