#!/usr/bin/env node
/**
 * Transparent `--import` preload that intercepts `esbuild` builds in desktop
 * test workers and replaces `src/i18n/keys.gen.ts` (1,528 static JSON imports,
 * ~14.1 MB) with a tiny lazy-loading Proxy backed by the pre-merged per-locale
 * JSON cache (`scripts/test-i18n-cache.mjs`).
 *
 * WHY THIS EXISTS. Over 800 desktop test files invoke `esbuild.build()` on
 * renderer modules that transitively import `src/i18n/messages.ts -> keys.gen.ts`.
 * Without this preload, every test worker bundles 14.1 MB of all 8 locales into
 * memory (~1,000+ worker-seconds of CI time and ~9.4 GB peak RSS across 3
 * workers). With this preload, zero test files need editing, bundles shrink by
 * ~23x, and only the locale(s) a test actually reads are parsed lazily on demand.
 *
 * SAFETY & BYPASS GUARANTEES.
 *  - Set `LO_DISABLE_I18N_PRELOAD=1` to stand down completely.
 *  - Skips any build requesting `metafile: true` (dependency graph audits).
 *  - Skips non-bundle builds (`!opts.bundle`, including omitted `bundle`, which
 *    esbuild defaults to `false`) and builds targeting `<repo>/out`.
 *  - Leaves `esbuild.buildSync` untouched because esbuild's synchronous API
 *    forbids plugins by design (`Cannot use plugins in synchronous API calls`).
 *  - Skips `entry-point` imports of `keys.gen.ts` directly.
 *  - Matches ONLY the exact resolved `<repo>/src/i18n/keys.gen.ts` path, so
 *    fixture tests that generate temporary `keys.gen.ts` files in `os.tmpdir()`
 *    (e.g. `typed-keys.test.mjs`, `activation.test.mjs`) are never intercepted.
 *  - Appends after any caller-supplied plugins so test-specific `keys.gen`
 *    plugins always take precedence.
 *  - The generated virtual module loads JSON via `process.getBuiltinModule("node:fs")`,
 *    requiring zero `import`/`require` statements so it works identically under
 *    `platform: "node"`, `"browser"`, and `"neutral"`, in both ESM and CJS
 *    outputs, and inside `data:text/javascript;base64,...` module URLs.
 */

import module, { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	DISABLE_ENV,
	KEYS_GEN_PATH,
	REPO_ROOT,
	resolveWorkerI18nCache,
} from "./test-i18n-cache.mjs";

const OUT_DIR = join(REPO_ROOT, "out");
const VIRTUAL_ESBUILD_URL = "lo-i18n-preload:esbuild";
const REAL_ESBUILD_URL = "lo-i18n-preload:esbuild-real";

function isUnderDir(candidate, dir) {
	const abs = resolve(candidate);
	return abs === dir || abs.startsWith(`${dir}/`) || abs.startsWith(`${dir}\\`);
}

function shouldInterceptBuild(opts) {
	if (!opts || typeof opts !== "object") return false;
	// esbuild defaults `bundle` to `false`; non-bundled builds never traverse
	// transitive imports like `keys.gen.ts` and must not have plugins appended.
	if (!opts.bundle) return false;
	if (opts.metafile === true) return false;
	if (typeof opts.outdir === "string" && isUnderDir(opts.outdir, OUT_DIR)) {
		return false;
	}
	if (typeof opts.outfile === "string" && isUnderDir(opts.outfile, OUT_DIR)) {
		return false;
	}
	return true;
}

function resolvesToRepoKeysGen(specifier, resolveDir) {
	if (!specifier || typeof specifier !== "string") return false;
	if (!/(?:^|[\\/])keys\.gen(?:\.ts)?$/.test(specifier)) return false;
	const base = isAbsolute(specifier)
		? specifier
		: resolveDir
			? resolve(resolveDir, specifier)
			: null;
	if (!base) return false;
	const withExt = base.endsWith(".ts") ? base : `${base}.ts`;
	return withExt === KEYS_GEN_PATH;
}

function buildVirtualKeysGenSource(cacheDir, locales) {
	// Zero `import`/`require` statements: `process.getBuiltinModule("node:fs")`
	// works across esbuild `platform: "node" | "browser" | "neutral"` and inside
	// `data:` module URLs without needing `node:fs` marked external.
	return `
const __fs = globalThis.process.getBuiltinModule("node:fs");
const __cacheDir = ${JSON.stringify(cacheDir)};
const __locales = ${JSON.stringify(locales)};
const __loaded = Object.create(null);

function __loadLocale(loc) {
	if (!(loc in __loaded)) {
		__loaded[loc] = JSON.parse(
			__fs.readFileSync(__cacheDir + "/" + loc + ".json", "utf8"),
		);
	}
	return __loaded[loc];
}

export const bundledEnglish = new Proxy(
	{},
	{
		get(_target, prop) {
			return __loadLocale("en")[prop];
		},
		has(_target, prop) {
			return prop in __loadLocale("en");
		},
		ownKeys() {
			return Reflect.ownKeys(__loadLocale("en"));
		},
		getOwnPropertyDescriptor(_target, prop) {
			const desc = Object.getOwnPropertyDescriptor(__loadLocale("en"), prop);
			return desc ? { ...desc, configurable: true } : undefined;
		},
	},
);

export const bundledCatalogues = {};
for (const __loc of __locales) {
	Object.defineProperty(bundledCatalogues, __loc, {
		enumerable: true,
		configurable: true,
		get() {
			return __loc === "en" ? bundledEnglish : __loadLocale(__loc);
		},
	});
}
`;
}

export function createI18nPreloadPlugin(cacheDir, locales) {
	const virtualSource = buildVirtualKeysGenSource(cacheDir, locales);
	return {
		name: "lo-i18n-preload",
		setup(builder) {
			builder.onResolve(
				{ filter: /(?:^|[\\/])keys\.gen(?:\.ts)?$/ },
				(args) => {
					if (args.kind === "entry-point") return undefined;
					if (!resolvesToRepoKeysGen(args.path, args.resolveDir)) {
						return undefined;
					}
					return {
						path: KEYS_GEN_PATH,
						namespace: "lo-i18n-preload",
					};
				},
			);
			builder.onLoad({ filter: /.*/, namespace: "lo-i18n-preload" }, () => ({
				contents: virtualSource,
				loader: "js",
				resolveDir: dirname(KEYS_GEN_PATH),
			}));
		},
	};
}

export function wrapEsbuildOptions(opts, plugin) {
	if (!shouldInterceptBuild(opts)) return opts;
	const existingPlugins = Array.isArray(opts.plugins) ? opts.plugins : [];
	if (existingPlugins.some((p) => p && p.name === "lo-i18n-preload")) {
		return opts;
	}
	// Append after caller plugins so any test-owned `keys.gen` plugin takes precedence.
	return {
		...opts,
		plugins: [...existingPlugins, plugin],
	};
}

const INSTALLED_SYMBOL = Symbol.for("local-operator-ui.i18n-preload.installed");

function installEsbuildPreload() {
	if (process.env[DISABLE_ENV] === "1") return;
	if (globalThis[INSTALLED_SYMBOL]) return;
	globalThis[INSTALLED_SYMBOL] = true;

	const { cacheDir, locales } = resolveWorkerI18nCache();
	const plugin = createI18nPreloadPlugin(cacheDir, locales);

	const req = createRequire(import.meta.url);
	let esbuildId;
	try {
		esbuildId = req.resolve("esbuild");
	} catch {
		return;
	}
	const realEsbuild = req(esbuildId);
	const wrappedEsbuild = {};
	for (const key of Object.keys(realEsbuild)) {
		wrappedEsbuild[key] = realEsbuild[key];
	}
	wrappedEsbuild.build = function buildWithI18nPreload(opts) {
		return realEsbuild.build(wrapEsbuildOptions(opts, plugin));
	};
	// Deliberately leave `wrappedEsbuild.buildSync === realEsbuild.buildSync`:
	// esbuild forbids plugins in synchronous API calls (`Cannot use plugins in
	// synchronous API calls`), so injecting our plugin breaks `buildSync` callers
	// such as `scripts/finder-reveal-scroll.test.mjs`.
	if (typeof realEsbuild.context === "function") {
		wrappedEsbuild.context = function contextWithI18nPreload(opts) {
			return realEsbuild.context(wrapEsbuildOptions(opts, plugin));
		};
	}

	// Patch CJS cache so `createRequire(...)("esbuild")` callers receive the wrapper.
	if (req.cache?.[esbuildId]) {
		req.cache[esbuildId].exports = wrappedEsbuild;
	}

	// Expose wrapper on a process-local symbol for the ESM module hook below.
	const WRAPPER_SYMBOL = Symbol.for("local-operator-ui.i18n-preload.esbuild");
	globalThis[WRAPPER_SYMBOL] = wrappedEsbuild;

	// Build a thin ESM module re-exporting every key from the wrapped esbuild
	// object so `import { build } from "esbuild"` and `import * as esbuild from
	// "esbuild"` both receive the wrapped functions synchronously.
	const exportNames = Object.keys(wrappedEsbuild).filter(
		(k) => k !== "default" && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k),
	);
	const virtualEsmSource = [
		`const __eb = globalThis[Symbol.for("local-operator-ui.i18n-preload.esbuild")];`,
		...exportNames.map((k) => `export const ${k} = __eb.${k};`),
		"export default __eb;",
	].join("\n");

	if (typeof module.registerHooks === "function") {
		module.registerHooks({
			resolve(specifier, context, nextResolve) {
				if (specifier === "esbuild" && context.parentURL !== REAL_ESBUILD_URL) {
					return {
						shortCircuit: true,
						url: VIRTUAL_ESBUILD_URL,
					};
				}
				return nextResolve(specifier, context);
			},
			load(url, context, nextLoad) {
				if (url === VIRTUAL_ESBUILD_URL) {
					return {
						shortCircuit: true,
						format: "module",
						source: virtualEsmSource,
					};
				}
				return nextLoad(url, context);
			},
		});
	} else if (typeof module.register === "function") {
		// Node 22.13–22.14 fallback when synchronous `registerHooks` is absent.
		const loaderUrl = pathToFileURL(
			join(dirname(fileURLToPath(import.meta.url)), "test-i18n-loader.mjs"),
		).href;
		module.register(loaderUrl, {
			data: { virtualEsmSource, virtualUrl: VIRTUAL_ESBUILD_URL },
		});
	}
}

installEsbuildPreload();
