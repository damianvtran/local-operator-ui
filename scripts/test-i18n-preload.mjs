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
 *  - Skips `format: "iife"` builds (self-contained browser scripts such as
 *    JSDOM `window.eval` overlay tests where neither `process` nor `require`
 *    exists).
 *  - Matches ONLY the exact resolved `<repo>/src/i18n/keys.gen.ts` path, so
 *    fixture tests that generate temporary `keys.gen.ts` files in `os.tmpdir()`
 *    (e.g. `typed-keys.test.mjs`, `activation.test.mjs`) are never intercepted.
 *  - Registers FIRST before caller-supplied plugins so our `onLoad` for the
 *    dedicated `lo-i18n-preload` namespace always handles our virtual module
 *    before any caller wildcard `onLoad` lacking a `namespace` filter (e.g.
 *    `onboarding-i18n-contract.test.mjs`).
 *  - The generated virtual module reads cached locale JSON via a host-bridged
 *    symbol (also bridged transiently into `node:vm` sandboxes that lack both
 *    `process` and `require`, e.g. `toast-lifetime.test.mjs`), falling back to
 *    `globalThis.process?.getBuiltinModule?.("node:fs")` and then CJS
 *    `require("node:fs")` so it works identically across `platform: "node"`,
 *    `"browser"`, and `"neutral"`, in ESM, CJS, `data:` URLs, and VM realms.
 */

import { readFileSync } from "node:fs";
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
const READ_LOCALE_KEY = "local-operator-ui.i18n-preload.readLocaleJson";
const READ_LOCALE_SYMBOL = Symbol.for(READ_LOCALE_KEY);

const rawLocaleJsonCache = new Map();

function readCachedLocaleJson(cacheDir, loc) {
	if (
		typeof loc !== "string" ||
		loc.length === 0 ||
		loc.includes("/") ||
		loc.includes("\\") ||
		loc.includes("..")
	) {
		throw new Error(`lo-i18n-preload: invalid locale ${JSON.stringify(loc)}`);
	}
	const filePath = join(cacheDir, `${loc}.json`);
	let raw = rawLocaleJsonCache.get(filePath);
	if (raw === undefined) {
		raw = readFileSync(filePath, "utf8");
		rawLocaleJsonCache.set(filePath, raw);
	}
	return raw;
}

function isUnderDir(candidate, dir) {
	const abs = resolve(candidate);
	return abs === dir || abs.startsWith(`${dir}/`) || abs.startsWith(`${dir}\\`);
}

function shouldInterceptBuild(opts) {
	if (!opts || typeof opts !== "object") return false;
	// esbuild defaults `bundle` to `false`; non-bundled builds never traverse
	// transitive imports like `keys.gen.ts` and must not have plugins injected.
	if (!opts.bundle) return false;
	// IIFE bundles are self-contained browser scripts (e.g. JSDOM `window.eval`
	// overlay documents) where neither Node globals nor `node:vm` hooks exist.
	if (opts.format === "iife") return false;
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
	// Zero `import`/`require` statements at top level so esbuild never emits a
	// static `node:fs` dependency under `platform: "browser" | "neutral"`.
	// Prefers the host-bridged reader (available both in the host realm and
	// transiently inside `node:vm` sandboxes that omit `process` and `require`),
	// falling back to `process.getBuiltinModule("node:fs")` and CJS `require`.
	// Returning raw JSON text and parsing inside the bundle's own realm keeps
	// `Object.prototype` identical to the realm's built-in `Object`.
	return `
const __readLocaleJson = globalThis[Symbol.for(${JSON.stringify(READ_LOCALE_KEY)})];
// Indirect lookup keeps esbuild from statically analyzing a \`require("node:fs")\`
// call and rejecting it under \`platform: "browser"\` or \`"neutral"\`.
const __req = typeof require === "function" ? require : null;
const __nodeFsId = "node:" + "fs";
const __fs =
	typeof __readLocaleJson === "function"
		? null
		: typeof globalThis.process !== "undefined" &&
				typeof globalThis.process.getBuiltinModule === "function"
			? globalThis.process.getBuiltinModule(__nodeFsId)
			: __req
				? __req(__nodeFsId)
				: null;
const __cacheDir = ${JSON.stringify(cacheDir)};
const __locales = ${JSON.stringify(locales)};
const __loaded = Object.create(null);

function __loadLocale(loc) {
	if (!(loc in __loaded)) {
		if (typeof __readLocaleJson === "function") {
			__loaded[loc] = JSON.parse(__readLocaleJson(__cacheDir, loc));
		} else if (__fs) {
			__loaded[loc] = JSON.parse(
				__fs.readFileSync(__cacheDir + "/" + loc + ".json", "utf8"),
			);
		} else {
			throw new Error(
				"lo-i18n-preload: cannot load locale " +
					JSON.stringify(loc) +
					" without node:fs in this realm",
			);
		}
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
	// Register FIRST so our `onLoad({ namespace: "lo-i18n-preload" })` runs
	// before any caller wildcard `onLoad` plugin that omits `namespace: "file"`.
	return {
		...opts,
		plugins: [plugin, ...existingPlugins],
	};
}

function installVmLocaleBridge(req) {
	// Expose the read-only cached JSON reader non-enumerably on the host realm.
	Object.defineProperty(globalThis, READ_LOCALE_SYMBOL, {
		value: readCachedLocaleJson,
		enumerable: false,
		configurable: true,
	});

	let vm;
	try {
		vm = req("node:vm");
	} catch {
		return;
	}

	const withTransientBridge = (fn, code, sandbox, rest, createIfMissing) => {
		if (typeof code !== "string" || !code.includes(READ_LOCALE_KEY)) {
			return fn.call(vm, code, sandbox, ...rest);
		}
		const target = createIfMissing && sandbox === undefined ? {} : sandbox;
		const canAttach =
			target !== null &&
			typeof target === "object" &&
			Object.isExtensible(target) &&
			!Object.prototype.hasOwnProperty.call(target, READ_LOCALE_SYMBOL);
		if (canAttach) {
			Object.defineProperty(target, READ_LOCALE_SYMBOL, {
				value: readCachedLocaleJson,
				enumerable: false,
				configurable: true,
			});
		}
		try {
			return fn.call(vm, code, target, ...rest);
		} finally {
			// The virtual module captures `__readLocaleJson` during evaluation, so
			// removing the symbol leaves zero trace on caller-owned sandboxes.
			if (canAttach) {
				delete target[READ_LOCALE_SYMBOL];
			}
		}
	};

	const origRunInNewContext = vm.runInNewContext;
	if (typeof origRunInNewContext === "function") {
		vm.runInNewContext = function runInNewContextWithI18nPreload(
			code,
			contextObject,
			...rest
		) {
			return withTransientBridge(
				origRunInNewContext,
				code,
				contextObject,
				rest,
				true,
			);
		};
	}

	const origRunInContext = vm.runInContext;
	if (typeof origRunInContext === "function") {
		vm.runInContext = function runInContextWithI18nPreload(
			code,
			contextifiedObject,
			...rest
		) {
			return withTransientBridge(
				origRunInContext,
				code,
				contextifiedObject,
				rest,
				false,
			);
		};
	}

	if (typeof module.syncBuiltinESMExports === "function") {
		module.syncBuiltinESMExports();
	}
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
	installVmLocaleBridge(req);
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
