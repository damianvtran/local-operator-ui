import assert from "node:assert/strict";
import test from "node:test";
import {
	cacheFamily,
	isTagRef,
	planCachePrune,
	pullRequestNumber,
} from "./prune-actions-caches.mjs";

const HOUR = 3_600_000;
const MB = 1024 * 1024;
const NOW = Date.parse("2026-11-30T22:00:00Z");

const isoAgo = (hours) => new Date(NOW - hours * HOUR).toISOString();

test("cacheFamily normalizes hashes, SHAs, and Electron versions while keeping OS/arch/mode distinct", () => {
	assert.equal(
		cacheFamily("electron-runtime-macOS-ARM64-45.1.0-dual-arch"),
		"electron-runtime-macOS-ARM64-dual-arch",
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
