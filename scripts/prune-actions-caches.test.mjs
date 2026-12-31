import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import {
	cacheFamily,
	computeGitHubHashFiles,
	expectedReleaseCacheKeys,
	isTagRef,
	listAllCaches,
	listOpenPrNumbers,
	parseCliArgs,
	planCachePrune,
	planReleaseCacheWarming,
	pullRequestNumber,
} from "./prune-actions-caches.mjs";

const HOUR = 3_600_000;
const MB = 1024 * 1024;
const NOW = Date.parse("2026-11-30T22:00:00Z");

const isoAgo = (hours) => new Date(NOW - hours * HOUR).toISOString();

test("cacheFamily normalizes hashes, SHAs, and stable/prerelease Electron versions while keeping OS/arch/mode distinct", () => {
	assert.equal(
		cacheFamily("electron-runtime-macOS-ARM64-45.1.0-dual-arch"),
		"electron-runtime-macOS-ARM64-dual-arch",
	);
	assert.equal(
		cacheFamily("electron-runtime-macOS-ARM64-45.1.0-beta.1-dual-arch"),
		"electron-runtime-macOS-ARM64-dual-arch",
	);
	assert.equal(
		cacheFamily("electron-runtime-macOS-ARM64-45.1.0-beta.1"),
		"electron-runtime-macOS-ARM64",
	);
	assert.equal(
		cacheFamily("electron-runtime-macOS-ARM64-45.1.0"),
		"electron-runtime-macOS-ARM64",
	);
	assert.equal(
		cacheFamily(
			"node-cache-Windows-x64-pnpm-9700d05f91fa9b917603744e732f3a405ad11b494a1438491dd8bfbc27feb098",
		),
		"node-cache-Windows-x64-pnpm",
	);
	assert.equal(
		cacheFamily(
			"pnpm-store-v1-macOS-ARM64-23256213c43893fff53c71ddb318a0209829217ade7585eb7839c3527133e8b6",
		),
		"pnpm-store-v1-macOS-ARM64",
	);
	assert.equal(
		cacheFamily(
			"tsbuildinfo-v1-c8e9c71a4f596b27885687c6f20cdf65c239f78dcb07ebddf9b919895023da16-6bad07ee5eda2b2b556872b79352e53e2c121bd8",
		),
		"tsbuildinfo-v1",
	);
	assert.equal(
		cacheFamily(
			"macos-bundled-runtime-v1-88b1c4f9b7e20123456789abcdef0123456789abcdef0123456789abcdef0123",
		),
		"macos-bundled-runtime-v1",
	);
	assert.equal(
		cacheFamily(
			"macos-computer-companion-v1-0123456789abcdef0123456789abcdef01234567",
		),
		"macos-computer-companion-v1",
	);
	assert.equal(
		cacheFamily(
			"windows-computer-companion-v1-0123456789abcdef0123456789abcdef01234567",
		),
		"windows-computer-companion-v1",
	);
	assert.equal(
		cacheFamily(
			"linux-computer-companion-v1-0123456789abcdef0123456789abcdef01234567",
		),
		"linux-computer-companion-v1",
	);
	assert.equal(
		cacheFamily("electron-runtime-Windows-X64-45.1.0-dual-arch"),
		"electron-runtime-Windows-X64-dual-arch",
	);
	assert.equal(isTagRef("refs/tags/v0.65.0"), true);
	assert.equal(isTagRef("refs/heads/refs/tags/v0.65.0"), true);
	assert.equal(isTagRef("refs/heads/main"), false);
	assert.equal(pullRequestNumber("refs/pull/2196/merge"), 2196);
	assert.equal(pullRequestNumber("refs/heads/main"), null);
});

test("planCachePrune deletes stale tags, closed/stale PRs, and excess main generations while protecting newest main caches", () => {
	const caches = [
		// Main: 3 generations of Linux node-cache (newest 2 kept, oldest deleted)
		{
			id: 1,
			key: "node-cache-Linux-x64-pnpm-aaaaaaaaaaaaaaaaaaaa",
			ref: "refs/heads/main",
			size_in_bytes: 200 * MB,
			last_accessed_at: isoAgo(1),
		},
		{
			id: 2,
			key: "node-cache-Linux-x64-pnpm-bbbbbbbbbbbbbbbbbbbb",
			ref: "refs/heads/main",
			size_in_bytes: 200 * MB,
			last_accessed_at: isoAgo(10),
		},
		{
			id: 3,
			key: "node-cache-Linux-x64-pnpm-cccccccccccccccccccc",
			ref: "refs/heads/main",
			size_in_bytes: 200 * MB,
			last_accessed_at: isoAgo(20),
		},
		// Immutable tags: one old (>12h) deleted, one fresh (2h) kept
		{
			id: 4,
			key: "electron-runtime-macOS-ARM64-45.1.0-dual-arch",
			ref: "refs/heads/refs/tags/v0.64.29",
			size_in_bytes: 234 * MB,
			last_accessed_at: isoAgo(24),
		},
		{
			id: 5,
			key: "electron-runtime-macOS-ARM64-45.1.0-dual-arch",
			ref: "refs/tags/v0.65.1",
			size_in_bytes: 234 * MB,
			last_accessed_at: isoAgo(2),
		},
		// PR caches: closed PR deleted immediately, open fresh PR kept, open stale (>48h) deleted
		{
			id: 6,
			key: "tsbuildinfo-v1-abc1234567890-def1234567890",
			ref: "refs/pull/2196/merge",
			size_in_bytes: 1 * MB,
			last_accessed_at: isoAgo(1),
		},
		{
			id: 7,
			key: "tsbuildinfo-v1-abc1234567890-1111234567890",
			ref: "refs/pull/2200/merge",
			size_in_bytes: 1 * MB,
			last_accessed_at: isoAgo(3),
		},
		{
			id: 8,
			key: "tsbuildinfo-v1-abc1234567890-2222234567890",
			ref: "refs/pull/2201/merge",
			size_in_bytes: 1 * MB,
			last_accessed_at: isoAgo(72),
		},
	];

	const plan = planCachePrune(caches, {
		nowMs: NOW,
		openPullRequests: new Set([2200, 2201]),
		keepMainPerFamily: 2,
		tagMaxAgeHours: 12,
		branchMaxAgeHours: 48,
		maxTotalMb: 6000,
	});

	const deletedById = new Map(
		plan.deletions.map((d) => [d.cache.id, d.reason]),
	);
	assert.equal(deletedById.get(3), "superseded-main");
	assert.equal(deletedById.get(4), "immutable-tag");
	assert.equal(deletedById.get(6), "closed-pr");
	assert.equal(deletedById.get(8), "stale-branch");
	assert.equal(deletedById.has(1), false);
	assert.equal(deletedById.has(2), false);
	assert.equal(deletedById.has(5), false);
	assert.equal(deletedById.has(7), false);
	assert.equal(plan.afterCount, 4);
});

test("planCachePrune quota safety valve evicts non-main and secondary main generations while never deleting newest main family entry", () => {
	const caches = [
		{
			id: 10,
			key: "node-cache-Linux-x64-pnpm-aaaaaaaaaaaaaaaaaaaa",
			ref: "refs/heads/main",
			size_in_bytes: 400 * MB,
			last_accessed_at: isoAgo(1),
		},
		{
			id: 11,
			key: "node-cache-Linux-x64-pnpm-bbbbbbbbbbbbbbbbbbbb",
			ref: "refs/heads/main",
			size_in_bytes: 400 * MB,
			last_accessed_at: isoAgo(5),
		},
		{
			id: 12,
			key: "node-cache-Windows-x64-pnpm-cccccccccccccccccccc",
			ref: "refs/pull/2205/merge",
			size_in_bytes: 400 * MB,
			last_accessed_at: isoAgo(2),
		},
	];

	const plan = planCachePrune(caches, {
		nowMs: NOW,
		openPullRequests: new Set([2205]),
		keepMainPerFamily: 2,
		maxTotalMb: 500,
	});
	const deletedById = new Map(
		plan.deletions.map((d) => [d.cache.id, d.reason]),
	);
	assert.equal(deletedById.get(12), "quota-pressure-branch");
	assert.equal(deletedById.get(11), "quota-pressure-main-older");
	assert.equal(deletedById.has(10), false);
	assert.equal(plan.afterBytes, 400 * MB);
});

test("CLI parser and planCachePrune reject NaN, negative, non-integer, and missing flag values (M5)", () => {
	for (const bad of [
		["--keep-main-per-family"],
		["--keep-main-per-family", "bad"],
		["--keep-main-per-family", "0"],
		["--keep-main-per-family", "1.5"],
		["--keep-main-per-family", "--dry-run"],
		["--purge-prefix", "--dry-run"],
		["--tag-max-age-hours", "-1"],
		["--branch-max-age-hours", "NaN"],
		["--max-total-mb", "Infinity"],
		["--repo"],
	]) {
		assert.throws(
			() => parseCliArgs(bad),
			`expected parseCliArgs(${JSON.stringify(bad)}) to reject`,
		);
	}
	assert.throws(() =>
		planCachePrune([], { nowMs: NOW, keepMainPerFamily: Number.NaN }),
	);
	assert.throws(() => planCachePrune([], { nowMs: NOW, keepMainPerFamily: 0 }));
});

test("expectedReleaseCacheKeys and planReleaseCacheWarming compute exact LF/CRLF/tree keys and skip warm platforms (B2, M4)", () => {
	const expected = expectedReleaseCacheKeys();
	assert.equal(expected.macos.length, 4);
	assert.equal(expected.windows.length, 4);
	assert.equal(expected.linux.length, 4);
	assert.ok(
		expected.macos.some((k) =>
			/^macos-computer-companion-v1-[0-9a-f]{40}$/.test(k),
		),
		"macos expected keys must include macos-computer-companion-v1-<tree>",
	);
	assert.ok(
		expected.windows.some((k) =>
			/^electron-runtime-Windows-X64-.+-dual-arch$/.test(k),
		),
		"windows expected keys must include dual-arch Electron runtime",
	);
	assert.ok(
		expected.windows.some((k) =>
			/^windows-computer-companion-v1-[0-9a-f]{40}$/.test(k),
		),
		"windows expected keys must include windows-computer-companion-v1-<tree>",
	);
	assert.ok(
		expected.linux.some((k) =>
			/^linux-computer-companion-v1-[0-9a-f]{40}$/.test(k),
		),
		"linux expected keys must include linux-computer-companion-v1-<tree>",
	);
	// LF and CRLF hashes of pnpm-lock.yaml must differ on a multi-line file.
	assert.notEqual(
		computeGitHubHashFiles(["pnpm-lock.yaml"], { crlf: false }),
		computeGitHubHashFiles(["pnpm-lock.yaml"], { crlf: true }),
	);

	// All 12 keys present on refs/heads/main -> zero warmers needed.
	const allPresent = [
		...expected.macos,
		...expected.windows,
		...expected.linux,
	].map((key) => ({ key, ref: "refs/heads/main" }));
	const noneNeeded = planReleaseCacheWarming(allPresent, expected);
	assert.equal(noneNeeded.needMacos, false);
	assert.equal(noneNeeded.needWindows, false);
	assert.equal(noneNeeded.needLinux, false);

	// Only missing Windows key on main (present only on a tag ref) -> only needWindows is true.
	const winMissing = allPresent.map((c) =>
		c.key === expected.windows[0] ? { ...c, ref: "refs/tags/v0.65.0" } : c,
	);
	const onlyWin = planReleaseCacheWarming(winMissing, expected);
	assert.equal(onlyWin.needMacos, false);
	assert.equal(onlyWin.needWindows, true);
	assert.equal(onlyWin.needLinux, false);
	assert.deepEqual(onlyWin.missing.windows, [expected.windows[0]]);
});

test("listAllCaches deduplicates by id and listOpenPrNumbers fails closed on truncated 10-page results (m2)", async () => {
	const dupPages = [
		{ actions_caches: Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })) },
		{ actions_caches: [{ id: 100 }, { id: 101 }] },
	];
	let idx = 0;
	const deduped = await listAllCaches("o/r", "tok", {
		fetchJson: async () => dupPages[idx++],
	});
	assert.equal(deduped.length, 101);

	const truncated = await listOpenPrNumbers("o/r", "tok", {
		fetchJson: async () =>
			Array.from({ length: 100 }, (_, i) => ({ number: i + 1 })),
	});
	assert.equal(truncated, null);
});

test("cache-maintenance.yml warms dual-arch Electron on macOS & Windows, caches companions, and probes exact main keys (B2, B3)", () => {
	const wf = parse(
		readFileSync(
			new URL("../.github/workflows/cache-maintenance.yml", import.meta.url),
			"utf8",
		),
	);
	assert.equal(
		wf.on.push.paths.includes("package.json"),
		false,
		"package.json is not part of any release cache key and must not trigger warming",
	);
	assert.ok(wf.on.push.paths.includes("native/computer/macos/**"));
	assert.ok(wf.on.push.paths.includes("native/computer/rust/**"));
	const probeStep = wf.jobs["check-release-caches"].steps.find((s) =>
		s.run?.includes("--check-release-caches"),
	);
	assert.ok(probeStep, "check-release-caches must probe via Actions Cache API");
	const x64Step = wf.jobs["warm-macos"].steps.find((s) =>
		s.run?.includes("npm_config_arch=x64 node ./bin/ensure-electron.js"),
	);
	assert.ok(
		x64Step,
		"warm-macos must fetch x64 Electron before saving the -dual-arch cache",
	);
	const winArm64Step = wf.jobs["warm-windows"].steps.find((s) =>
		s.run?.includes("npm_config_arch=arm64 node ./bin/ensure-electron.js"),
	);
	assert.ok(
		winArm64Step,
		"warm-windows must fetch arm64 Electron before saving the -dual-arch cache",
	);
	for (const [jobId, prefix] of [
		["warm-macos", "macos-computer-companion-v1-"],
		["warm-windows", "windows-computer-companion-v1-"],
		["warm-linux", "linux-computer-companion-v1-"],
	]) {
		const step = wf.jobs[jobId].steps.find((s) =>
			String(s.with?.key || "").startsWith(prefix),
		);
		assert.ok(step, `${jobId} must warm ${prefix}*`);
		assert.equal(step.uses, "actions/cache@v4");
	}
});
