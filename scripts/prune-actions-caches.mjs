#!/usr/bin/env node
/**
 * Prune stale, unshareable, and superseded GitHub Actions caches so shared
 * `refs/heads/main` caches stay well below the 10 GB repo quota and are never
 * surprise-evicted by tag-scoped or stale PR-scoped duplicates.
 *
 * Pure planning logic (`planCachePrune`, `cacheFamily`) is exported for unit
 * testing; executing this file directly applies the plan via the GitHub REST
 * API (or prints it with `--dry-run`).
 */

import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const HOUR_MS = 3_600_000;
const MB = 1024 * 1024;
const HASH_SEGMENT_RE = /^[0-9a-f]{12,}$/i;
const VERSION_SEGMENT_RE = /^v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/i;
const RUN_ID_RE = /^\d{5,}$/;
const ELECTRON_FAMILY_RE =
	/^(electron-runtime-[^-]+-[^-]+)-[^-]+(-dual-arch)?$/;
const NODE_FAMILY_RE = /^(node-cache-[^-]+-[^-]+-[^-]+)-/;
const PNPM_STORE_FAMILY_RE = /^(pnpm-store-v\d+-[^-]+-[^-]+)-/;
const UV_FAMILY_RE = /^(setup-uv-\d+-(?:[^-]+-){2,4}\d+\.\d+\.\d+)-/;
const TEST_CACHE_FAMILY_RE = /^(test-cache-v\d+-[^-]+-py\d+\.\d+)-/;
const TSBUILDINFO_FAMILY_RE = /^(tsbuildinfo-v\d+)-/;
const NATIVE_VENV_FAMILY_RE = /^(native-core-venvs-v\d+-[^-]+-[^-]+)-/;
const TAG_REF_RE = /(?:^|\/)refs\/tags\//;
const PR_REF_RE = /^refs\/pull\/(\d+)\/(?:merge|head)$/;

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

	// Known multi-segment prefixes with structured fields
	const electronMatch = ELECTRON_FAMILY_RE.exec(raw);
	if (electronMatch) {
		return `${electronMatch[1]}${electronMatch[2] || ""}`;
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
 * @param {Set<number>} [opts.openPullRequests] If provided, PR caches whose PR number is not in this set are deleted immediately.
 */
export function planCachePrune(caches, opts = {}) {
	const nowMs = opts.nowMs ?? Date.now();
	const defaultRef = `refs/heads/${opts.defaultBranch || "main"}`;
	const tagMaxAgeMs = (opts.tagMaxAgeHours ?? 12) * HOUR_MS;
	const branchMaxAgeMs = (opts.branchMaxAgeHours ?? 48) * HOUR_MS;
	const keepMainPerFamily = Math.max(1, opts.keepMainPerFamily ?? 2);
	const maxTotalBytes = (opts.maxTotalMb ?? 6000) * MB;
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

async function listAllCaches(repo, token) {
	const all = [];
	for (let page = 1; page <= 20; page++) {
		const data = await ghJson(
			`https://api.github.com/repos/${repo}/actions/caches?per_page=100&page=${page}`,
			token,
		);
		const batch = data.actions_caches || [];
		all.push(...batch);
		if (batch.length < 100) break;
	}
	return all;
}

async function listOpenPrNumbers(repo, token) {
	const open = new Set();
	for (let page = 1; page <= 10; page++) {
		const batch = await ghJson(
			`https://api.github.com/repos/${repo}/pulls?state=open&per_page=100&page=${page}`,
			token,
		);
		if (!Array.isArray(batch)) break;
		for (const pr of batch) {
			if (typeof pr.number === "number") open.add(pr.number);
		}
		if (batch.length < 100) break;
	}
	return open;
}

function parseCliArgs(argv) {
	const opts = {
		repo: process.env.GITHUB_REPOSITORY || "",
		defaultBranch: "main",
		tagMaxAgeHours: 12,
		branchMaxAgeHours: 48,
		keepMainPerFamily: 2,
		maxTotalMb: 6000,
		purgePrefixes: [],
		dryRun: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--dry-run") opts.dryRun = true;
		else if (arg === "--repo") opts.repo = argv[++i];
		else if (arg === "--default-branch") opts.defaultBranch = argv[++i];
		else if (arg === "--tag-max-age-hours")
			opts.tagMaxAgeHours = Number(argv[++i]);
		else if (arg === "--branch-max-age-hours")
			opts.branchMaxAgeHours = Number(argv[++i]);
		else if (arg === "--keep-main-per-family")
			opts.keepMainPerFamily = Number(argv[++i]);
		else if (arg === "--max-total-mb") opts.maxTotalMb = Number(argv[++i]);
		else if (arg === "--purge-prefix") opts.purgePrefixes.push(argv[++i]);
		else throw new Error(`Unknown argument: ${arg}`);
	}
	return opts;
}

async function main() {
	const opts = parseCliArgs(process.argv.slice(2));
	const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
	if (!opts.repo) {
		console.error("Missing --repo or GITHUB_REPOSITORY");
		process.exit(2);
	}
	if (!token) {
		console.error("Missing GITHUB_TOKEN or GH_TOKEN");
		process.exit(2);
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
			} catch (err) {
				failedCount += 1;
				console.warn(`Failed deleting cache ${d.cache.id}: ${err.message}`);
			}
		}
	}

	const fmtMb = (b) => `${(b / MB).toFixed(1)} MB`;
	const lines = [
		`### GitHub Actions Cache Retention (${opts.repo})${opts.dryRun ? " [DRY RUN]" : ""}`,
		`- Before: **${plan.beforeCount}** caches (**${fmtMb(plan.beforeBytes)}**)`,
		`- Planned deletions: **${plan.deletions.length}** (**${fmtMb(plan.deletedBytes)}**)${opts.dryRun ? "" : ` — deleted ${deletedCount}, failed ${failedCount}`}`,
		`- Projected remaining: **${plan.afterCount}** caches (**${fmtMb(plan.afterBytes)}**)`,
	];
	for (const [reason, stat] of byReason.entries()) {
		lines.push(`  - \`${reason}\`: ${stat.count} (${fmtMb(stat.bytes)})`);
	}
	const report = `${lines.join("\n")}\n`;
	process.stdout.write(report);
	if (process.env.GITHUB_STEP_SUMMARY) {
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`, "utf8");
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
