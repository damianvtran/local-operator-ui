import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import {
	CACHE_DIR_ENV,
	DISABLE_ENV,
	REPO_ROOT,
	ensureI18nCache,
	resolveWorkerI18nCache,
} from "./test-i18n-cache.mjs";
import { wrapEsbuildOptions } from "./test-i18n-preload.mjs";

const PRELOAD_URL = pathToFileURL(
	join(REPO_ROOT, "scripts", "test-i18n-preload.mjs"),
).href;

test("content-hashed i18n cache builds, hits cleanly, and invalidates on any JSON change", () => {
	const scratch = mkdtempSync(join(tmpdir(), "lo-i18n-cache-test-"));
	try {
		const cataloguesDir = join(scratch, "catalogues");
		const cacheRoot = join(scratch, "cache");
		mkdirSync(join(cataloguesDir, "en"), { recursive: true });
		mkdirSync(join(cataloguesDir, "fr"), { recursive: true });
		writeFileSync(
			join(cataloguesDir, "en", "ui.sample.json"),
			JSON.stringify({ "ui.sample.hello": "Hello" }),
		);
		// Context sidecars must never pollute the merged message map.
		writeFileSync(
			join(cataloguesDir, "en", "ui.sample.context.json"),
			JSON.stringify({ "ui.sample.hello": "translator note" }),
		);
		writeFileSync(
			join(cataloguesDir, "fr", "ui.sample.json"),
			JSON.stringify({ "ui.sample.hello": "Bonjour" }),
		);

		const first = ensureI18nCache({ cataloguesDir, cacheRoot });
		assert.equal(first.hit, false);
		assert.deepEqual(first.locales, ["en", "fr"]);
		assert.deepEqual(
			JSON.parse(readFileSync(join(first.cacheDir, "en.json"), "utf8")),
			{ "ui.sample.hello": "Hello" },
		);

		const second = ensureI18nCache({ cataloguesDir, cacheRoot });
		assert.equal(second.hit, true);
		assert.equal(second.hash, first.hash);

		// Editing a catalogue JSON must produce a brand-new hash (stale data impossible).
		writeFileSync(
			join(cataloguesDir, "fr", "ui.sample.json"),
			JSON.stringify({ "ui.sample.hello": "Salut" }),
		);
		const third = ensureI18nCache({ cataloguesDir, cacheRoot });
		assert.equal(third.hit, false);
		assert.notEqual(third.hash, first.hash);
		assert.deepEqual(
			JSON.parse(readFileSync(join(third.cacheDir, "fr.json"), "utf8")),
			{ "ui.sample.hello": "Salut" },
		);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("preload shrinks bundles >20x, preserves all locales/keys, and supports platform: browser", () => {
	const cache = ensureI18nCache();
	const probe = `
		import assert from "node:assert/strict";
		import { build } from "esbuild";

		const out = await build({
			stdin: {
				contents: 'export { bundledEnglish, bundledCatalogues } from "./src/i18n/keys.gen"; export { t } from "./src/i18n/messages"; export { setLocale } from "./src/i18n/locale";',
				resolveDir: process.cwd(),
			},
			bundle: true,
			format: "esm",
			platform: "browser",
			write: false,
		});
		const bytes = out.outputFiles[0].text.length;
		// Stock keys.gen.ts bundles ~14.1 MB; virtual lazy proxy stays well under 500 KB.
		assert.ok(bytes < 500_000, "expected <500 KB bundle, got " + bytes);
		const mod = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
		assert.equal(mod.bundledCatalogues.en, mod.bundledEnglish);
		assert.equal(Object.getPrototypeOf(mod.bundledEnglish), Object.prototype);
		assert.ok(Object.keys(mod.bundledCatalogues).includes("fr"));
		assert.ok(Object.keys(mod.bundledCatalogues).includes("ur"));
		assert.ok(Object.keys(mod.bundledEnglish).length > 5000);
		mod.setLocale("fr");
		const key = Object.keys(mod.bundledEnglish)[0];
		assert.equal(mod.t(key), mod.bundledCatalogues.fr[key]);
		console.log("OK:" + bytes);
	`;
	const run = spawnSync(
		process.execPath,
		[`--import=${PRELOAD_URL}`, "--input-type=module", "-e", probe],
		{
			cwd: REPO_ROOT,
			encoding: "utf8",
			env: { ...process.env, [CACHE_DIR_ENV]: cache.cacheDir },
		},
	);
	assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
	assert.match(run.stdout, /OK:\d+/);
});

test("preload bypasses metafile builds, opt-out env var, and tmpdir fixture keys.gen.ts", () => {
	const cache = ensureI18nCache();
	const scratch = mkdtempSync(join(tmpdir(), "lo-i18n-fixture-"));
	try {
		writeFileSync(
			join(scratch, "keys.gen.ts"),
			'export const bundledEnglish = { "fixture.key": "from-fixture" }; export const bundledCatalogues = { en: bundledEnglish };',
		);
		const probe = `
			import assert from "node:assert/strict";
			import { build } from "esbuild";

			// 1. Fixture keys.gen.ts outside the repo must NOT be intercepted.
			const fix = await build({
				stdin: { contents: 'export { bundledEnglish } from "./keys.gen";', resolveDir: ${JSON.stringify(scratch)} },
				bundle: true,
				format: "esm",
				platform: "node",
				write: false,
			});
			const fixMod = await import("data:text/javascript;base64," + Buffer.from(fix.outputFiles[0].text).toString("base64"));
			assert.deepEqual(fixMod.bundledEnglish, { "fixture.key": "from-fixture" });

			// 2. metafile: true must bypass preload so graph audits see real keys.gen.ts.
			const meta = await build({
				stdin: { contents: 'export { bundledEnglish } from "./src/i18n/keys.gen";', resolveDir: process.cwd() },
				bundle: true,
				format: "esm",
				platform: "node",
				metafile: true,
				write: false,
			});
			assert.ok(Object.keys(meta.metafile.inputs).includes("src/i18n/keys.gen.ts"));
			console.log("BYPASS_OK");
		`;
		const run = spawnSync(
			process.execPath,
			[`--import=${PRELOAD_URL}`, "--input-type=module", "-e", probe],
			{
				cwd: REPO_ROOT,
				encoding: "utf8",
				env: { ...process.env, [CACHE_DIR_ENV]: cache.cacheDir },
			},
		);
		assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
		assert.match(run.stdout, /BYPASS_OK/);

		// 3. LO_DISABLE_I18N_PRELOAD=1 stands down completely.
		const disabled = spawnSync(
			process.execPath,
			[
				`--import=${PRELOAD_URL}`,
				"--input-type=module",
				"-e",
				`import { build } from "esbuild"; const out = await build({ stdin: { contents: 'export { bundledEnglish } from "./src/i18n/keys.gen";', resolveDir: process.cwd() }, bundle: true, format: "esm", platform: "node", write: false }); console.log("LEN:" + out.outputFiles[0].text.length);`,
			],
			{
				cwd: REPO_ROOT,
				encoding: "utf8",
				env: { ...process.env, [DISABLE_ENV]: "1" },
			},
		);
		assert.equal(disabled.status, 0, `${disabled.stdout}\n${disabled.stderr}`);
		const len = Number(disabled.stdout.match(/LEN:(\d+)/)?.[1] ?? 0);
		assert.ok(len > 1_000_000, `expected full un-preloaded bundle, got ${len}`);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("preload exports match real bundledEnglish key-for-key when checked via direct import", async () => {
	// Ensure direct test process (without preload if invoked raw, or with preload
	// under run-desktop-tests) agrees with the flat cache built from disk.
	const cache = ensureI18nCache();
	const cachedEn = JSON.parse(
		readFileSync(join(cache.cacheDir, "en.json"), "utf8"),
	);
	const out = await build({
		stdin: {
			contents: 'export { bundledEnglish } from "./src/i18n/keys.gen";',
			resolveDir: REPO_ROOT,
		},
		bundle: true,
		format: "esm",
		platform: "node",
		metafile: true, // forces real keys.gen.ts even under preload
		write: false,
	});
	const realMod = await import(
		`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`
	);
	assert.deepEqual(cachedEn, realMod.bundledEnglish);
});

test("preload leaves esbuild.buildSync intact (esbuild forbids plugins in synchronous calls)", () => {
	const cache = ensureI18nCache();
	const probe = `
		import assert from "node:assert/strict";
		import { createRequire } from "node:module";
		import { buildSync } from "esbuild";

		const esmOut = buildSync({
			stdin: {
				contents: 'export const answer = 42;',
				resolveDir: process.cwd(),
				loader: "ts",
			},
			bundle: true,
			format: "esm",
			platform: "node",
			write: false,
		});
		assert.match(esmOut.outputFiles[0].text, /42/);

		const req = createRequire(import.meta.url);
		const cjsEsbuild = req("esbuild");
		const cjsOut = cjsEsbuild.buildSync({
			stdin: {
				contents: 'export const answer = 99;',
				resolveDir: process.cwd(),
				loader: "ts",
			},
			bundle: true,
			format: "esm",
			platform: "node",
			write: false,
		});
		assert.match(cjsOut.outputFiles[0].text, /99/);
		console.log("BUILDSYNC_OK");
	`;
	const run = spawnSync(
		process.execPath,
		[`--import=${PRELOAD_URL}`, "--input-type=module", "-e", probe],
		{
			cwd: REPO_ROOT,
			encoding: "utf8",
			env: { ...process.env, [CACHE_DIR_ENV]: cache.cacheDir },
		},
	);
	assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
	assert.match(run.stdout, /BUILDSYNC_OK/);
});

test("wrapEsbuildOptions skips non-bundled and iife builds, and registers preload first", () => {
	const fakePlugin = { name: "lo-i18n-preload", setup() {} };
	const callerPlugin = { name: "caller-wildcard-onload", setup() {} };

	const omittedBundle = { entryPoints: ["a.ts"], write: false };
	assert.equal(wrapEsbuildOptions(omittedBundle, fakePlugin), omittedBundle);

	const falseBundle = { entryPoints: ["a.ts"], bundle: false, write: false };
	assert.equal(wrapEsbuildOptions(falseBundle, fakePlugin), falseBundle);

	const iifeBundle = {
		entryPoints: ["a.ts"],
		bundle: true,
		format: "iife",
		platform: "browser",
		write: false,
	};
	assert.equal(wrapEsbuildOptions(iifeBundle, fakePlugin), iifeBundle);

	const trueBundle = {
		entryPoints: ["a.ts"],
		bundle: true,
		write: false,
		plugins: [callerPlugin],
	};
	const wrapped = wrapEsbuildOptions(trueBundle, fakePlugin);
	assert.notEqual(wrapped, trueBundle);
	assert.deepEqual(wrapped.plugins, [fakePlugin, callerPlugin]);
});

test("preload supports vm.runInNewContext without process/require, bypasses format: iife, and wins over wildcard caller onLoad plugins", () => {
	const cache = ensureI18nCache();
	const probe = `
		import assert from "node:assert/strict";
		import { readFileSync } from "node:fs";
		import { createRequire } from "node:module";
		import vm, { runInNewContext } from "node:vm";
		import { build } from "esbuild";

		// 1. CJS bundle executed in vm.runInNewContext with NO process and NO require
		//    (matches toast-lifetime.test.mjs and toast-close-placement.test.mjs).
		const cjsOut = await build({
			stdin: {
				contents: 'export { t } from "./src/i18n/messages"; export { setLocale } from "./src/i18n/locale"; export { bundledEnglish } from "./src/i18n/keys.gen";',
				resolveDir: process.cwd(),
			},
			bundle: true,
			format: "cjs",
			platform: "node",
			write: false,
		});
		assert.ok(cjsOut.outputFiles[0].text.length < 500_000, "CJS bundle should use preload");
		const sandbox = { module: { exports: {} } };
		sandbox.exports = sandbox.module.exports;
		runInNewContext(cjsOut.outputFiles[0].text, sandbox);
		assert.deepEqual(Object.getOwnPropertySymbols(sandbox), [], "no bridge symbol leaked onto sandbox");
		assert.equal(runInNewContext("typeof globalThis.process", sandbox), "undefined");
		const key = Object.keys(sandbox.module.exports.bundledEnglish)[0];
		assert.equal(sandbox.module.exports.t(key), sandbox.module.exports.bundledEnglish[key]);
		sandbox.module.exports.setLocale("fr");
		assert.equal(typeof sandbox.module.exports.t(key), "string");
		assert.ok(sandbox.module.exports.t(key).length > 0);

		// 1b. Standalone CJS execution in vm.Script (bypassing runInNewContext bridge)
		//     with require present and process omitted still falls back to require("node:fs").
		const req = createRequire(import.meta.url);
		const reqSandbox = { module: { exports: {} }, require: req };
		reqSandbox.exports = reqSandbox.module.exports;
		new vm.Script(cjsOut.outputFiles[0].text).runInNewContext(reqSandbox);
		assert.equal(reqSandbox.module.exports.t(key), reqSandbox.module.exports.bundledEnglish[key]);

		// 2. format: "iife" bypasses preload so self-contained browser bundles run in
		//    isolated realms (e.g. JSDOM window.eval) with neither process nor require.
		const iifeOut = await build({
			stdin: {
				contents: 'import { bundledEnglish } from "./src/i18n/keys.gen"; globalThis.__sample = bundledEnglish["ui.common.connection.transport_failure"];',
				resolveDir: process.cwd(),
			},
			bundle: true,
			format: "iife",
			platform: "browser",
			write: false,
		});
		assert.ok(iifeOut.outputFiles[0].text.length > 1_000_000, "IIFE bundle must bypass preload");
		const browserRealm = {};
		new vm.Script(iifeOut.outputFiles[0].text).runInNewContext(browserRealm);
		assert.equal(typeof browserRealm.__sample, "string");
		assert.ok(browserRealm.__sample.length > 0);

		// 3. Caller plugin with wildcard onLoad lacking namespace: "file" must NOT
		//    intercept our lo-i18n-preload virtual namespace (matches onboarding-i18n-contract.test.mjs).
		let sawVirtualNamespace = false;
		const wildcardOut = await build({
			stdin: {
				contents: 'export { t } from "./src/i18n/messages";',
				resolveDir: process.cwd(),
			},
			bundle: true,
			format: "esm",
			platform: "node",
			write: false,
			plugins: [
				{
					name: "wildcard-ts-onload",
					setup(builder) {
						builder.onLoad({ filter: /\\.(ts|tsx)$/ }, (args) => {
							if (args.namespace === "lo-i18n-preload") {
								sawVirtualNamespace = true;
							}
							return {
								contents: readFileSync(args.path, "utf8"),
								loader: args.path.endsWith(".tsx") ? "tsx" : "ts",
							};
						});
					},
				},
			],
		});
		assert.equal(sawVirtualNamespace, false, "preload onLoad must win before caller wildcard onLoad");
		assert.ok(wildcardOut.outputFiles[0].text.length < 500_000, "wildcard build should stay preloaded");
		const wildMod = await import("data:text/javascript;base64," + Buffer.from(wildcardOut.outputFiles[0].text).toString("base64"));
		assert.equal(wildMod.t(key), sandbox.module.exports.bundledEnglish[key]);
		console.log("COMPAT_OK");
	`;
	const run = spawnSync(
		process.execPath,
		[`--import=${PRELOAD_URL}`, "--input-type=module", "-e", probe],
		{
			cwd: REPO_ROOT,
			encoding: "utf8",
			env: { ...process.env, [CACHE_DIR_ENV]: cache.cacheDir },
		},
	);
	assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
	assert.match(run.stdout, /COMPAT_OK/);
});

test("resolveWorkerI18nCache validates locale JSON existence and rebuilds on partial purge", () => {
	const scratch = mkdtempSync(join(tmpdir(), "lo-i18n-worker-cache-"));
	try {
		const cataloguesDir = join(scratch, "catalogues");
		const cacheRoot = join(scratch, "cache");
		mkdirSync(join(cataloguesDir, "en"), { recursive: true });
		mkdirSync(join(cataloguesDir, "fr"), { recursive: true });
		writeFileSync(
			join(cataloguesDir, "en", "ui.sample.json"),
			JSON.stringify({ "ui.sample.hello": "Hello" }),
		);
		writeFileSync(
			join(cataloguesDir, "fr", "ui.sample.json"),
			JSON.stringify({ "ui.sample.hello": "Bonjour" }),
		);

		const built = ensureI18nCache({ cataloguesDir, cacheRoot });
		const hit = resolveWorkerI18nCache({
			envDir: built.cacheDir,
			cataloguesDir,
			cacheRoot,
		});
		assert.equal(hit.hit, true);
		assert.equal(hit.cacheDir, built.cacheDir);
		assert.deepEqual(hit.locales, ["en", "fr"]);

		// Simulate a tmpdir reaper deleting one locale JSON while leaving manifest.json.
		rmSync(join(built.cacheDir, "fr.json"));
		const rebuilt = resolveWorkerI18nCache({
			envDir: built.cacheDir,
			cataloguesDir,
			cacheRoot,
		});
		assert.equal(rebuilt.hit, false);
		assert.deepEqual(
			JSON.parse(readFileSync(join(rebuilt.cacheDir, "fr.json"), "utf8")),
			{ "ui.sample.hello": "Bonjour" },
		);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});
