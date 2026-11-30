/**
 * Content-hashed flat JSON cache for `src/i18n/catalogues/<locale>/*.json`.
 *
 * WHY THIS EXISTS. `src/i18n/keys.gen.ts` statically imports ~1,528 namespace
 * JSON files across 8 locales (~14 MB). Over 800 desktop test files run
 * `esbuild.build()` over modules that transitively import `keys.gen.ts`,
 * spending ~1,000+ worker-seconds and ~9 GB peak RSS re-bundling identical
 * catalogue JSON hundreds of times.
 *
 * Building one merged JSON file per locale under `os.tmpdir()`, keyed by the
 * SHA-256 of every catalogue file's path and bytes, lets `run-desktop-tests.mjs`
 * prepare the cache ONCE before spawning test workers and guarantees stale
 * data is impossible (any edit to any catalogue JSON produces a fresh hash).
 *
 * DETERMINISM. Files within each locale are merged in the exact natural
 * digit-run order `scripts/i18n/generate.mjs` uses, so duplicate-key spread
 * precedence is identical to `src/i18n/keys.gen.ts`.
 */

import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const CATALOGUES_DIR = join(REPO_ROOT, "src", "i18n", "catalogues");
export const KEYS_GEN_PATH = join(REPO_ROOT, "src", "i18n", "keys.gen.ts");

/** Pre-built cache directory passed from `run-desktop-tests.mjs` to workers. */
export const CACHE_DIR_ENV = "LO_I18N_PRELOAD_CACHE_DIR";
/** Escape hatch: set to `1` to bypass the esbuild i18n preload completely. */
export const DISABLE_ENV = "LO_DISABLE_I18N_PRELOAD";

const PATH_RUN_RE = /\d+|\D/g;
const DIGIT_RUN_RE = /^\d+$/;

function compareCataloguePaths(left, right) {
	const a = left.match(PATH_RUN_RE) ?? [];
	const b = right.match(PATH_RUN_RE) ?? [];
	for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
		const x = a[index];
		const y = b[index];
		if (x === y) continue;
		if (DIGIT_RUN_RE.test(x) && DIGIT_RUN_RE.test(y)) {
			const numberX = BigInt(x);
			const numberY = BigInt(y);
			if (numberX !== numberY) return numberX < numberY ? -1 : 1;
		}
		return x < y ? -1 : 1;
	}
	if (a.length !== b.length) return a.length < b.length ? -1 : 1;
	return left < right ? -1 : left > right ? 1 : 0;
}

function listLocaleCatalogues(cataloguesDir = CATALOGUES_DIR) {
	const locales = readdirSync(cataloguesDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort();
	const plan = [];
	for (const locale of locales) {
		const dir = join(cataloguesDir, locale);
		const files = readdirSync(dir, { withFileTypes: true })
			.filter(
				(entry) =>
					entry.isFile() &&
					entry.name.endsWith(".json") &&
					!entry.name.endsWith(".context.json"),
			)
			.map((entry) => entry.name)
			.sort(compareCataloguePaths);
		plan.push({ locale, dir, files });
	}
	return plan;
}

/**
 * Ensure a content-hashed cache directory exists containing one merged JSON
 * file per locale plus `manifest.json`. Safe for concurrent callers: each file
 * is written to a PID-qualified sibling and atomically renamed into place.
 */
export function ensureI18nCache({
	cataloguesDir = CATALOGUES_DIR,
	cacheRoot = join(tmpdir(), "lo-i18n-cache"),
} = {}) {
	const plan = listLocaleCatalogues(cataloguesDir);
	const hasher = createHash("sha256");
	const rawByLocale = new Map();

	for (const { locale, dir, files } of plan) {
		hasher.update(`L:${locale}\0`);
		const buffers = [];
		for (const file of files) {
			const raw = readFileSync(join(dir, file));
			hasher.update(`F:${file}:${raw.length}\0`);
			hasher.update(raw);
			buffers.push(raw);
		}
		rawByLocale.set(locale, buffers);
	}

	const hash = hasher.digest("hex").slice(0, 16);
	const locales = plan.map((entry) => entry.locale);
	const cacheDir = join(cacheRoot, hash);
	const manifestPath = join(cacheDir, "manifest.json");

	if (existsSync(manifestPath)) {
		try {
			const existing = JSON.parse(readFileSync(manifestPath, "utf8"));
			if (
				existing &&
				existing.hash === hash &&
				Array.isArray(existing.locales) &&
				existing.locales.every((loc) =>
					existsSync(join(cacheDir, `${loc}.json`)),
				)
			) {
				return { cacheDir, locales: existing.locales, hash, hit: true };
			}
		} catch {
			// Corrupted or partial manifest — rebuild cleanly below.
		}
	}

	mkdirSync(cacheDir, { recursive: true });
	const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;

	for (const { locale } of plan) {
		const merged = {};
		for (const raw of rawByLocale.get(locale)) {
			Object.assign(merged, JSON.parse(raw.toString("utf8")));
		}
		const target = join(cacheDir, `${locale}.json`);
		const tmp = `${target}.${suffix}`;
		writeFileSync(tmp, JSON.stringify(merged));
		renameSync(tmp, target);
	}

	const manifestTmp = `${manifestPath}.${suffix}`;
	writeFileSync(manifestTmp, JSON.stringify({ hash, locales }));
	renameSync(manifestTmp, manifestPath);

	return { cacheDir, locales, hash, hit: false };
}

/**
 * Fast worker-side reader: if the parent runner already populated
 * `LO_I18N_PRELOAD_CACHE_DIR`, read its `manifest.json` directly without
 * re-hashing 1,528 files in every worker process — verifying every listed
 * `<loc>.json` file still exists so a partially purged tmpdir cleanly falls
 * back to `ensureI18nCache()` instead of throwing lazily in `__loadLocale`.
 */
export function resolveWorkerI18nCache({
	envDir = process.env[CACHE_DIR_ENV],
	cataloguesDir = CATALOGUES_DIR,
	cacheRoot = join(tmpdir(), "lo-i18n-cache"),
} = {}) {
	if (envDir) {
		const manifestPath = join(envDir, "manifest.json");
		if (existsSync(manifestPath)) {
			try {
				const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
				if (
					Array.isArray(manifest?.locales) &&
					manifest.locales.length > 0 &&
					manifest.locales.every(
						(loc) =>
							typeof loc === "string" &&
							loc.length > 0 &&
							existsSync(join(envDir, `${loc}.json`)),
					)
				) {
					return {
						cacheDir: envDir,
						locales: manifest.locales,
						hash: manifest.hash ?? "",
						hit: true,
					};
				}
			} catch {
				// Fall through to self-building a fresh content-hashed cache.
			}
		}
	}
	return ensureI18nCache({ cataloguesDir, cacheRoot });
}
