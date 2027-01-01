#!/usr/bin/env node
/**
 * GitHub Actions cache retention & cross-branch/release cache probing.
 *
 * Modes:
 *   - Default (prune): prunes immutable `refs/tags/*` caches (>12h), closed or
 *     stale PR/branch caches (>48h), and superseded `refs/heads/main`
 *     generations (>2 per family) with a soft quota safety valve so shared
 *     `main` caches never hit GitHub's 10 GB eviction cliff.
 *   - `--check-release-caches`: computes the exact 12 shared `refs/heads/main`
 *     release cache keys (LF hashes for macOS/Linux, CRLF hashes for Windows,
 *     and OS-independent Git tree hashes for native companion sources)
 *     and checks them against the live Actions Cache API so `warm-macos`,
 *     `warm-windows`, and `warm-linux` only boot when a key is truly missing.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isEntryPoint } from "./entry-point.mjs";

const HOUR_MS = 3_600_000;
const MB = 1024 * 1024;
const HASH_SEGMENT_RE = /^[0-9a-f]{12,}$/i;
const VERSION_SEGMENT_RE = /^v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/i;
const RUN_ID_RE = /^\d{5,}$/;
const CRLF_NORMALIZE_RE = /\r?\n/g;
const ELECTRON_LOCK_RE =
	/^ {6}electron:\n {8}specifier: \S+\n {8}version: (\S+)$/m;
const ELECTRON_PEER_SUFFIX_RE = /\(.*$/;
const ELECTRON_FAMILY_RE =
	/^(electron-runtime-(?:Linux|macOS|Windows)-(?:X64|ARM64|x64|arm64))-(.+?)(-dual-arch)?$/;
const NODE_FAMILY_RE = /^(node-cache-[^-]+-[^-]+-[^-]+)-/;
const PNPM_STORE_FAMILY_RE = /^(pnpm-store-v\d+-[^-]+-[^-]+)-/;
const UV_FAMILY_RE = /^(setup-uv-\d+-(?:[^-]+-){2,4}\d+\.\d+\.\d+)-/;
const TEST_CACHE_FAMILY_RE = /^(test-cache-v\d+-[^-]+-py\d+\.\d+)-/;
const TSBUILDINFO_FAMILY_RE = /^(tsbuildinfo-v\d+)-/;
const NATIVE_VENV_FAMILY_RE = /^(native-core-venvs-v\d+-[^-]+-[^-]+)-/;
const TAG_REF_RE = /(?:^|\/)refs\/tags\//;
const PR_REF_RE = /^refs\/pull\/(\d+)\/(?:merge|head)$/;

/**
 * Exact sorted input lists for the shared release caches seeded on `main` and
 * restored read-only in `.github/workflows/publish.yml`.
 */
export const RELEASE_CACHE_INPUTS = {
	macosBundledRuntime: [
		"scripts/bundled-runtime-layout.mjs",
		"scripts/prune-python-seed.mjs",
		"scripts/setup-python-resource.sh",
		"src/shared/bundled-runtime-layout.json",
	],
	windowsBundledUv: [
		"scripts/bundled-runtime-layout.mjs",
		"scripts/setup-python-resource.ps1",
		"src/shared/bundled-runtime-layout.json",
	],
	linuxBundledUv: [
		"scripts/bundled-runtime-layout.mjs",
		"scripts/setup-python-resource.sh",
		"src/shared/bundled-runtime-layout.json",
	],
	pnpmLock: ["pnpm-lock.yaml"],
	macosComputerCompanionDir: "native/computer/macos",
	rustComputerCompanionDir: "native/computer/rust",
};

/**
 * Resolve the immutable Git tree SHA for a tracked directory (e.g.
 * `native/computer/macos` or `native/computer/rust`).
 *
 * Why a Git tree hash instead of `hashFiles('<dir>/**')`: GitHub Actions'
 * `hashFiles` iterates `@actions/glob`'s `globGenerator()`, which streams
 * unsorted `fs.promises.readdir()` results (non-deterministic on Linux ext4
 * and DFS-ordered differently across NTFS/APFS/ext4, plus CRLF differences on
 * Windows). `git rev-parse HEAD:<dir>` is 100% identical across macOS,
 * Windows, Linux, and `check-release-caches`, and ignores untracked build
 * artifacts (`target/`, `.build/`).
 *
 * @param {string} relDir
 * @param {string} [root]
 * @returns {string}
 */
export function resolveGitTreeHash(relDir, root = process.cwd()) {
	const out = execFileSync("git", ["rev-parse", `HEAD:${relDir}`], {
		cwd: root,
		encoding: "utf8",
	}).trim();
	if (!/^[0-9a-f]{40}$/i.test(out)) {
		throw new Error(
			`Could not resolve Git tree hash for HEAD:${relDir} (got ${JSON.stringify(out)})`,
		);
	}
	return out;
}

/**
 * Reproduce GitHub Actions `hashFiles(...)` SHA-256 hex digest over sorted
 * repo-relative paths. When `crlf` is true, line endings are normalized to
 * CRLF to match Windows checkouts (`core.autocrlf=true`).
 *
 * @param {string[]} relPaths
 * @param {object} [opts]
 * @param {string} [opts.root]
 * @param {boolean} [opts.crlf]
 * @returns {string}
 */
export function computeGitHubHashFiles(relPaths, opts = {}) {
	const root = opts.root ?? process.cwd();
	const crlf = Boolean(opts.crlf);
	const outer = createHash("sha256");
	for (const rel of [...relPaths].sort()) {
		let buf = readFileSync(resolve(root, rel));
		if (crlf) {
			buf = Buffer.from(
				buf.toString("utf8").replace(CRLF_NORMALIZE_RE, "\r\n"),
				"utf8",
			);
		}
		outer.update(createHash("sha256").update(buf).digest());
	}
	return outer.digest("hex");
}

/**
 * Read the resolved Electron version from `pnpm-lock.yaml` (CRLF-safe).
 *
 * @param {string} [root]
 * @returns {string}
 */
export function resolveElectronVersion(root = process.cwd()) {
	const lock = readFileSync(resolve(root, "pnpm-lock.yaml"), "utf8").replace(
		CRLF_NORMALIZE_RE,
		"\n",
	);
	const match = ELECTRON_LOCK_RE.exec(lock);
	if (!match) {
		throw new Error(
			"Could not find resolved optionalDependencies.electron entry in pnpm-lock.yaml",
		);
	}
	return match[1].replace(ELECTRON_PEER_SUFFIX_RE, "");
}

/**
 * Compute all 12 exact shared `refs/heads/main` release cache keys grouped by OS.
 *
 * @param {string} [root]
 */
export function expectedReleaseCacheKeys(root = process.cwd()) {
	const electronVer = resolveElectronVersion(root);
	const lfLock = computeGitHubHashFiles(RELEASE_CACHE_INPUTS.pnpmLock, {
		root,
		crlf: false,
	});
	const crlfLock = computeGitHubHashFiles(RELEASE_CACHE_INPUTS.pnpmLock, {
		root,
		crlf: true,
	});
	const macosCompanionTree = resolveGitTreeHash(
		RELEASE_CACHE_INPUTS.macosComputerCompanionDir,
		root,
	);
	const rustCompanionTree = resolveGitTreeHash(
		RELEASE_CACHE_INPUTS.rustComputerCompanionDir,
		root,
	);
	return {
		macos: [
			`macos-bundled-runtime-v1-${computeGitHubHashFiles(RELEASE_CACHE_INPUTS.macosBundledRuntime, { root, crlf: false })}`,
			`electron-runtime-macOS-ARM64-${electronVer}-dual-arch`,
			`pnpm-store-v1-macOS-ARM64-${lfLock}`,
			`macos-computer-companion-v1-${macosCompanionTree}`,
		],
		windows: [
			`windows-bundled-uv-v1-${computeGitHubHashFiles(RELEASE_CACHE_INPUTS.windowsBundledUv, { root, crlf: true })}`,
			`electron-runtime-Windows-X64-${electronVer}-dual-arch`,
			`pnpm-store-v1-Windows-X64-${crlfLock}`,
			`windows-computer-companion-v1-${rustCompanionTree}`,
		],
		linux: [
			`linux-bundled-uv-v1-${computeGitHubHashFiles(RELEASE_CACHE_INPUTS.linuxBundledUv, { root, crlf: false })}`,
			`electron-runtime-Linux-X64-${electronVer}`,
			`pnpm-store-v1-Linux-X64-${lfLock}`,
			`linux-computer-companion-v1-${rustCompanionTree}`,
		],
	};
}

/**
 * Decide which platform warmers must run based on exact key presence on
 * `refs/heads/<defaultBranch>`.
 *
 * @param {Array<{key:string, ref:string}>} caches
 * @param {{macos:string[], windows:string[], linux:string[]}} expected
 * @param {string} [defaultBranch]
 */
export function planReleaseCacheWarming(
	caches,
	expected,
	defaultBranch = "main",
) {
	const defaultRef = `refs/heads/${defaultBranch}`;
	const present = new Set(
		caches
			.filter((c) => String(c.ref || "") === defaultRef)
			.map((c) => String(c.key || "")),
	);
	const missing = {
		macos: expected.macos.filter((k) => !present.has(k)),
		windows: expected.windows.filter((k) => !present.has(k)),
		linux: expected.linux.filter((k) => !present.has(k)),
	};
	return {
		needMacos: missing.macos.length > 0,
		needWindows: missing.windows.length > 0,
		needLinux: missing.linux.length > 0,
		missing,
	};
}

/**
 * Derive a stable cache family name by stripping trailing hashes/versions/SHAs
 * while keeping OS, arch, toolchain, and mode qualifiers distinct.
 *
 * @param {string} key
 * @returns {string}
 */
export function cacheFamily(key) {
	const raw = String(key || "").trim();
	if (!raw) return "unknown";

	const electronMatch = ELECTRON_FAMILY_RE.exec(raw);
	if (electronMatch) {
		return `${electronMatch[1]}${electronMatch[3] || ""}`;
	}

	const nodeMatch = NODE_FAMILY_RE.exec(raw);
	if (nodeMatch) return nodeMatch[1];

	const pnpmStoreMatch = PNPM_STORE_FAMILY_RE.exec(raw);
	if (pnpmStoreMatch) return pnpmStoreMatch[1];

	const uvMatch = UV_FAMILY_RE.exec(raw);
	if (uvMatch) return uvMatch[1];

	const testCacheMatch = TEST_CACHE_FAMILY_RE.exec(raw);
	if (testCacheMatch) return testCacheMatch[1];

	const tsMatch = TSBUILDINFO_FAMILY_RE.exec(raw);
	if (tsMatch) return tsMatch[1];

	const nativeVenvMatch = NATIVE_VENV_FAMILY_RE.exec(raw);
	if (nativeVenvMatch) return nativeVenvMatch[1];

	// Generic fallback: drop trailing hex hashes / semver / numeric run IDs
	const parts = raw.split("-");
	while (parts.length > 2) {
		const tail = parts[parts.length - 1];
		if (
			HASH_SEGMENT_RE.test(tail) ||
			VERSION_SEGMENT_RE.test(tail) ||
			RUN_ID_RE.test(tail)
		) {
			parts.pop();
		} else {
			break;
		}
	}
	return parts.join("-");
}

/**
 * @param {string} ref
 * @returns {boolean}
 */
export function isTagRef(ref) {
	return TAG_REF_RE.test(String(ref || ""));
}

/**
 * @param {string} ref
 * @returns {number | null}
 */
export function pullRequestNumber(ref) {
	const m = PR_REF_RE.exec(String(ref || ""));
	return m ? Number(m[1]) : null;
}

function timestampMs(cache) {
	const raw = cache.last_accessed_at || cache.created_at || "";
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? ms : 0;
}

function requireFiniteNonNegative(value, name) {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new Error(`Invalid ${name}: expected a finite number >= 0`);
	}
	return value;
}

function requirePositiveInteger(value, name) {
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		!Number.isFinite(value) ||
		value < 1
	) {
		throw new Error(`Invalid ${name}: expected an integer >= 1`);
	}
	return value;
}

/**
 * Compute which caches to delete and why.
 *
 * @param {Array<{id:number, key:string, ref:string, size_in_bytes:number, created_at?:string, last_accessed_at?:string}>} caches
 * @param {object} [opts]
 * @param {number} [opts.nowMs]
 * @param {string} [opts.defaultBranch]
 * @param {number} [opts.tagMaxAgeHours]
 * @param {number} [opts.branchMaxAgeHours]
 * @param {number} [opts.keepMainPerFamily]
 * @param {number} [opts.maxTotalMb]
 * @param {string[]} [opts.purgePrefixes]
 * @param {Set<number> | null} [opts.openPullRequests] If provided, PR caches whose PR number is not in this set are deleted immediately.
 */
export function planCachePrune(caches, opts = {}) {
	const nowMs = requireFiniteNonNegative(opts.nowMs ?? Date.now(), "nowMs");
	const defaultRef = `refs/heads/${opts.defaultBranch || "main"}`;
	const tagMaxAgeMs =
		requireFiniteNonNegative(opts.tagMaxAgeHours ?? 12, "tagMaxAgeHours") *
		HOUR_MS;
	const branchMaxAgeMs =
		requireFiniteNonNegative(
			opts.branchMaxAgeHours ?? 48,
			"branchMaxAgeHours",
		) * HOUR_MS;
	const keepMainPerFamily = requirePositiveInteger(
		opts.keepMainPerFamily ?? 2,
		"keepMainPerFamily",
	);
	const maxTotalBytes =
		requireFiniteNonNegative(opts.maxTotalMb ?? 6000, "maxTotalMb") * MB;
	const purgePrefixes = opts.purgePrefixes ?? [];
	const openPrs = opts.openPullRequests ?? null;

	/** @type {Map<number, {cache: any, reason: string}>} */
	const toDelete = new Map();
	/** @type {Array<any>} */
	const remainingMain = [];
	/** @type {Array<any>} */
	const remainingOther = [];

	for (const c of caches) {
		const key = String(c.key || "");
		const ref = String(c.ref || "");
		const ageMs = Math.max(0, nowMs - timestampMs(c));

		if (purgePrefixes.some((prefix) => prefix && key.startsWith(prefix))) {
			toDelete.set(c.id, { cache: c, reason: "legacy-prefix" });
			continue;
		}
		if (isTagRef(ref)) {
			if (ageMs >= tagMaxAgeMs) {
				toDelete.set(c.id, { cache: c, reason: "immutable-tag" });
			} else {
				remainingOther.push(c);
			}
			continue;
		}
		if (ref === defaultRef) {
			remainingMain.push(c);
			continue;
		}
		const prNum = pullRequestNumber(ref);
		if (prNum !== null && openPrs !== null && !openPrs.has(prNum)) {
			toDelete.set(c.id, { cache: c, reason: "closed-pr" });
			continue;
		}
		if (ageMs >= branchMaxAgeMs) {
			toDelete.set(c.id, { cache: c, reason: "stale-branch" });
			continue;
		}
		remainingOther.push(c);
	}

	// Cap main branch caches per family (keep newest N by last_accessed_at/created_at).
	/** @type {Map<string, Array<any>>} */
	const mainByFamily = new Map();
	for (const c of remainingMain) {
		const fam = cacheFamily(c.key);
		if (!mainByFamily.has(fam)) mainByFamily.set(fam, []);
		mainByFamily.get(fam).push(c);
	}
	/** @type {Array<any>} */
	const keptMain = [];
	for (const group of mainByFamily.values()) {
		group.sort((a, b) => timestampMs(b) - timestampMs(a) || b.id - a.id);
		group.forEach((c, idx) => {
			if (idx < keepMainPerFamily) {
				keptMain.push(c);
			} else {
				toDelete.set(c.id, { cache: c, reason: "superseded-main" });
			}
		});
	}

	// Soft quota safety valve: keep total below maxTotalBytes by trimming oldest
	// non-main caches first, then oldest secondary main generations (never the
	// single newest entry of a main family).
	const kept = [...keptMain, ...remainingOther];
	let totalBytes = kept.reduce((acc, c) => acc + (c.size_in_bytes || 0), 0);
	if (totalBytes > maxTotalBytes) {
		const evictableOther = [...remainingOther].sort(
			(a, b) => timestampMs(a) - timestampMs(b) || a.id - b.id,
		);
		for (const c of evictableOther) {
			if (totalBytes <= maxTotalBytes) break;
			toDelete.set(c.id, { cache: c, reason: "quota-pressure-branch" });
			totalBytes -= c.size_in_bytes || 0;
		}
	}
	if (totalBytes > maxTotalBytes && keepMainPerFamily > 1) {
		/** @type {Array<any>} */
		const secondaryMain = [];
		for (const group of mainByFamily.values()) {
			// Index 0 is the newest main entry for this family — protect it.
			for (let i = 1; i < Math.min(group.length, keepMainPerFamily); i++) {
				secondaryMain.push(group[i]);
			}
		}
		secondaryMain.sort(
			(a, b) => timestampMs(a) - timestampMs(b) || a.id - b.id,
		);
		for (const c of secondaryMain) {
			if (totalBytes <= maxTotalBytes) break;
			toDelete.set(c.id, { cache: c, reason: "quota-pressure-main-older" });
			totalBytes -= c.size_in_bytes || 0;
		}
	}

	const deletions = Array.from(toDelete.values());
	const beforeBytes = caches.reduce(
		(acc, c) => acc + (c.size_in_bytes || 0),
		0,
	);
	const deletedBytes = deletions.reduce(
		(acc, d) => acc + (d.cache.size_in_bytes || 0),
		0,
	);
	return {
		deletions,
		beforeCount: caches.length,
		afterCount: caches.length - deletions.length,
		beforeBytes,
		afterBytes: Math.max(0, beforeBytes - deletedBytes),
		deletedBytes,
	};
}

async function ghJson(url, token, method = "GET") {
	const resp = await fetch(url, {
		method,
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${token}`,
			"X-GitHub-Api-Version": "2022-11-28",
			"User-Agent": "local-operator-cache-gc",
		},
	});
	if (method === "DELETE") {
		if (resp.status === 204 || resp.status === 404) return null;
		const body = await resp.text();
		throw new Error(`DELETE ${url} failed (${resp.status}): ${body}`);
	}
	if (!resp.ok) {
		const body = await resp.text();
		throw new Error(`${method} ${url} failed (${resp.status}): ${body}`);
	}
	return resp.json();
}

export async function listAllCaches(
	repo,
	token,
	{ ref = "", fetchJson = ghJson } = {},
) {
	const byId = new Map();
	const refParam = ref ? `&ref=${encodeURIComponent(ref)}` : "";
	for (let page = 1; page <= 20; page++) {
		const data = await fetchJson(
			`https://api.github.com/repos/${repo}/actions/caches?per_page=100&page=${page}${refParam}`,
			token,
		);
		const batch = data.actions_caches || [];
		for (const item of batch) {
			if (item && typeof item.id === "number") {
				byId.set(item.id, item);
			}
		}
		if (batch.length < 100) break;
	}
	return Array.from(byId.values());
}

export async function listOpenPrNumbers(
	repo,
	token,
	{ fetchJson = ghJson } = {},
) {
	const open = new Set();
	for (let page = 1; page <= 10; page++) {
		const batch = await fetchJson(
			`https://api.github.com/repos/${repo}/pulls?state=open&per_page=100&page=${page}`,
			token,
		);
		if (!Array.isArray(batch)) break;
		for (const pr of batch) {
			if (typeof pr.number === "number") open.add(pr.number);
		}
		if (batch.length < 100) return open;
	}
	// Page 10 returned a full page of 100 PRs: list may be truncated, so fail
	// closed (fall back to age-only PR pruning rather than mistaking open PRs
	// beyond page 10 for closed ones).
	return null;
}

function nextArgValue(argv, idx, flag) {
	const next = argv[idx + 1];
	if (next === undefined || next.startsWith("--")) {
		throw new Error(`Missing value for ${flag}`);
	}
	return next;
}

export function parseCliArgs(argv) {
	const opts = {
		repo: process.env.GITHUB_REPOSITORY || "",
		defaultBranch: "main",
		tagMaxAgeHours: 12,
		branchMaxAgeHours: 48,
		keepMainPerFamily: 2,
		maxTotalMb: 6000,
		purgePrefixes: [],
		dryRun: false,
		checkReleaseCaches: false,
		root: process.cwd(),
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--dry-run") {
			opts.dryRun = true;
		} else if (arg === "--check-release-caches") {
			opts.checkReleaseCaches = true;
		} else if (arg === "--repo") {
			opts.repo = nextArgValue(argv, i++, arg);
		} else if (arg === "--default-branch") {
			opts.defaultBranch = nextArgValue(argv, i++, arg);
		} else if (arg === "--root") {
			opts.root = nextArgValue(argv, i++, arg);
		} else if (arg === "--tag-max-age-hours") {
			opts.tagMaxAgeHours = requireFiniteNonNegative(
				Number(nextArgValue(argv, i++, arg)),
				arg,
			);
		} else if (arg === "--branch-max-age-hours") {
			opts.branchMaxAgeHours = requireFiniteNonNegative(
				Number(nextArgValue(argv, i++, arg)),
				arg,
			);
		} else if (arg === "--keep-main-per-family") {
			opts.keepMainPerFamily = requirePositiveInteger(
				Number(nextArgValue(argv, i++, arg)),
				arg,
			);
		} else if (arg === "--max-total-mb") {
			opts.maxTotalMb = requireFiniteNonNegative(
				Number(nextArgValue(argv, i++, arg)),
				arg,
			);
		} else if (arg === "--purge-prefix") {
			opts.purgePrefixes.push(nextArgValue(argv, i++, arg));
		} else {
			throw new Error(`Unknown argument: ${arg}`);
		}
	}
	return opts;
}

async function runCheckReleaseCaches(opts, token) {
	const defaultRef = `refs/heads/${opts.defaultBranch}`;
	const expected = expectedReleaseCacheKeys(opts.root);
	const caches = await listAllCaches(opts.repo, token, { ref: defaultRef });
	const plan = planReleaseCacheWarming(caches, expected, opts.defaultBranch);

	if (process.env.GITHUB_OUTPUT) {
		appendFileSync(
			process.env.GITHUB_OUTPUT,
			`need_macos=${plan.needMacos}\nneed_windows=${plan.needWindows}\nneed_linux=${plan.needLinux}\n`,
			"utf8",
		);
	}
	const lines = [
		`### Shared Release Cache Probe (${opts.repo}@${opts.defaultBranch})`,
		`- \`need_macos\`: **${plan.needMacos}** (${plan.missing.macos.length}/${expected.macos.length} missing)`,
		`- \`need_windows\`: **${plan.needWindows}** (${plan.missing.windows.length}/${expected.windows.length} missing)`,
		`- \`need_linux\`: **${plan.needLinux}** (${plan.missing.linux.length}/${expected.linux.length} missing)`,
	];
	for (const os of ["macos", "windows", "linux"]) {
		for (const k of plan.missing[os]) {
			lines.push(`  - missing (${os}): \`${k}\``);
		}
	}
	const report = `${lines.join("\n")}\n`;
	process.stdout.write(report);
	if (process.env.GITHUB_STEP_SUMMARY) {
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`, "utf8");
	}
}

async function main() {
	let opts;
	try {
		opts = parseCliArgs(process.argv.slice(2));
	} catch (err) {
		console.error(`prune-actions-caches: ${err.message}`);
		process.exit(2);
	}
	const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
	if (!opts.repo) {
		console.error("Missing --repo or GITHUB_REPOSITORY");
		process.exit(2);
	}
	if (!token) {
		console.error("Missing GITHUB_TOKEN or GH_TOKEN");
		process.exit(2);
	}

	if (opts.checkReleaseCaches) {
		await runCheckReleaseCaches(opts, token);
		return;
	}

	const caches = await listAllCaches(opts.repo, token);
	let openPrs = null;
	try {
		openPrs = await listOpenPrNumbers(opts.repo, token);
	} catch (err) {
		console.warn(
			`Could not list open PRs (falling back to age-only PR pruning): ${err.message}`,
		);
	}

	const plan = planCachePrune(caches, { ...opts, openPullRequests: openPrs });
	const byReason = new Map();
	for (const d of plan.deletions) {
		const cur = byReason.get(d.reason) || { count: 0, bytes: 0 };
		cur.count += 1;
		cur.bytes += d.cache.size_in_bytes || 0;
		byReason.set(d.reason, cur);
	}

	let deletedCount = 0;
	let actualDeletedBytes = 0;
	let failedCount = 0;
	if (!opts.dryRun) {
		for (const d of plan.deletions) {
			try {
				await ghJson(
					`https://api.github.com/repos/${opts.repo}/actions/caches/${d.cache.id}`,
					token,
					"DELETE",
				);
				deletedCount += 1;
				actualDeletedBytes += d.cache.size_in_bytes || 0;
			} catch (err) {
				failedCount += 1;
				console.warn(`Failed deleting cache ${d.cache.id}: ${err.message}`);
			}
		}
	}

	const fmtMb = (b) => `${(b / MB).toFixed(1)} MB`;
	const finalCount = opts.dryRun
		? plan.afterCount
		: Math.max(0, plan.beforeCount - deletedCount);
	const finalBytes = opts.dryRun
		? plan.afterBytes
		: Math.max(0, plan.beforeBytes - actualDeletedBytes);
	const lines = [
		`### GitHub Actions Cache Retention (${opts.repo})${opts.dryRun ? " [DRY RUN]" : ""}`,
		`- Before: **${plan.beforeCount}** caches (**${fmtMb(plan.beforeBytes)}**)`,
		`- Planned deletions: **${plan.deletions.length}** (**${fmtMb(plan.deletedBytes)}**)${opts.dryRun ? "" : ` — deleted ${deletedCount} (${fmtMb(actualDeletedBytes)}), failed ${failedCount}`}`,
		`- ${opts.dryRun ? "Projected remaining" : "Remaining"}: **${finalCount}** caches (**${fmtMb(finalBytes)}**)`,
	];
	for (const [reason, stat] of byReason.entries()) {
		lines.push(`  - \`${reason}\`: ${stat.count} (${fmtMb(stat.bytes)})`);
	}
	const report = `${lines.join("\n")}\n`;
	process.stdout.write(report);
	if (process.env.GITHUB_STEP_SUMMARY) {
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`, "utf8");
	}
	if (failedCount > 0) {
		process.exitCode = 1;
	}
}

if (isEntryPoint(import.meta.url)) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
