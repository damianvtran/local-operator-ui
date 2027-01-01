/**
 * Shared esbuild plugins that keep in-memory Node test bundles small and fast
 * without altering the behaviour under test.
 *
 * WHY THIS EXISTS:
 * 1. `src/i18n/keys.gen.ts` statically imports ~2,640 JSON files across 12
 *    locales (~26 MB) so Vite bundles every shipped language into the app.
 *    Non-i18n unit/JSDOM tests that only exercise English (or register a
 *    synthetic catalogue at runtime via `registerCatalogue`) otherwise pay
 *    esbuild + V8 to parse ~24 MB of unused locale JSON on every test file.
 *    `enOnlyCataloguesPlugin()` strips non-`en` static imports in a single
 *    `onLoad` hook on `src/i18n/keys.gen.ts`, keeping `bundledEnglish`, `t()`,
 *    `setLocale()`, and `registerCatalogue()` intact.
 * 2. Setting `packages: "external"` avoids bundling hundreds of thousands of
 *    lines of `node_modules` (React Query, Radix, Zod, Recharts, etc.), but
 *    Node's ESM loader refuses `@mui/material/styles` as a directory import
 *    (`ERR_UNSUPPORTED_DIR_IMPORT`). `muiNodeEntrypointsPlugin()` rewrites
 *    that specifier to MUI's real Node CJS entrypoint
 *    `@mui/material/node/styles/index.js`, so tests keep the real MUI runtime
 *    instead of stubbing `@shared/themes`.
 */

import { readFileSync } from "node:fs";

const LINE_ENDING_RE = /\r\n?/g;
const KEYS_GEN_FILTER = /[/\\]src[/\\]i18n[/\\]keys\.gen\.ts$/;
const CATALOGUE_IMPORT = /^import\s+\w+\s+from\s+"\.\/catalogues\/([^/]+)\//;
const LOCALE_BLOCK_START =
	/^\t(?:"([^"]+)"|([a-zA-Z-]+)):\s*(\{|bundledEnglish)/;
const MUI_STYLES_FILTER = /^@mui\/material\/styles$/;

/**
 * Strip unused static catalogue imports from `src/i18n/keys.gen.ts` while
 * preserving `bundledEnglish`, `MessageParams`, runtime `registerCatalogue`,
 * and any locales explicitly requested via `keepLocales` (default `["en"]`).
 */
export function enOnlyCataloguesPlugin({ keepLocales = ["en"] } = {}) {
	const keep = new Set(keepLocales);
	keep.add("en");
	return {
		name: "en-only-catalogues",
		setup(build) {
			build.onLoad({ filter: KEYS_GEN_FILTER }, (args) => {
				const raw = readFileSync(args.path, "utf8").replace(
					LINE_ENDING_RE,
					"\n",
				);
				const start = raw.indexOf("export const bundledCatalogues");
				const end = start === -1 ? -1 : raw.indexOf("};", start);
				if (start === -1 || end === -1) {
					return { contents: raw, loader: "ts" };
				}
				const head = raw
					.slice(0, start)
					.split("\n")
					.filter((line) => {
						const match = line.match(CATALOGUE_IMPORT);
						return !match || keep.has(match[1]);
					})
					.join("\n");
				const blockLines = raw.slice(start, end + 2).split("\n");
				const filteredBlock = [];
				let skippingLocale = false;
				for (const line of blockLines) {
					if (skippingLocale) {
						if (line === "\t},") skippingLocale = false;
						continue;
					}
					const match = line.match(LOCALE_BLOCK_START);
					if (match) {
						const locale = match[1] ?? match[2];
						if (!keep.has(locale)) {
							if (match[3] === "{") skippingLocale = true;
							continue;
						}
					}
					filteredBlock.push(line);
				}
				const tail = raw.slice(end + 2);
				return {
					contents: `${head}\n${filteredBlock.join("\n")}\n${tail}`,
					loader: "ts",
				};
			});
		},
	};
}

/**
 * Redirect `@mui/material/styles` to MUI's Node-compatible entrypoint so
 * `packages: "external"` works cleanly in Node ESM without directory-import errors.
 */
export function muiNodeEntrypointsPlugin() {
	return {
		name: "mui-node-entrypoints",
		setup(build) {
			build.onResolve({ filter: MUI_STYLES_FILTER }, () => ({
				path: "@mui/material/node/styles/index.js",
				external: true,
			}));
		},
	};
}

/** Default plugin pair for fast `packages: "external"` tests. */
export function fastTestBundlePlugins(options) {
	return [enOnlyCataloguesPlugin(options), muiNodeEntrypointsPlugin()];
}
