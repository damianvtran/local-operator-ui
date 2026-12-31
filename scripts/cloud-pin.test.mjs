import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * PINNING A RADIENT CLOUD ROW GOES THROUGH THE CLOUD OP (P7 launch QA, defect 1).
 *
 * P4 owns cloud pin state: `PATCH /v1/desktop/cloud-sessions/{bare}` with
 * `{pinned}`. The local pin index (`pinFacts` / `view.pins`) is the desktop
 * catalogue's own, never the cloud row's — its `pinned` is server-authoritative
 * and comes back on the next list/stream summary. The sidebar's shared pin
 * handler used to demand a defined `pinned` before doing anything, so a cloud
 * row whose summary had not yet settled (or a wire row without the field) was a
 * silent no-op; these tests pin both the relaxed guard and the store branch that
 * actually issues the PATCH (optimistic pin, server refetch keeps it, refusal
 * reverts, unpin symmetric).
 */

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
if (!globalThis.crypto?.randomUUID) globalThis.crypto = dom.window.crypto;

const bundle = await build({
	stdin: {
		contents: [
			'export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";',
			'export { normalizeCloudSession } from "./src/renderer/src/shared/cloud-types";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	define: { "import.meta.env": "{}" },
	external: ["react", "react-dom", "@tanstack/react-query"],
});
const bundlePath = new URL(
	`./_cloud-pin-${process.pid}.bundle.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const m = await import(bundlePath.href);
await unlink(bundlePath).catch(() => {});

const BARE = "a483c3eac736f038eb8d771f34a1f158";
const CANONICAL = `cloud:${BARE}`;

/** Install a desktop transport double and record every op the store sends. */
const withTransport = (respond) => {
	const ops = [];
	window.api = {
		desktop: {
			request: async (request) => {
				ops.push(request);
				return respond(request);
			},
		},
	};
	return ops;
};
const ok = (request) => ({
	status: 200,
	body: {
		result: { session: { id: request.sessionId, pinned: request.pinned } },
	},
});

const seedCloudRow = (overrides = {}) => {
	const store = m.useCanonicalSessionsStore;
	const summary = m.normalizeCloudSession({
		id: BARE,
		status: "running",
		compute_mode: "cheap",
		pinned: false,
	});
	store.getState().settleCloudCatalogue([summary], { capacityEnabled: true });
	const row = store.getState().sessions.find((r) => r.session_id === CANONICAL);
	assert.ok(row, "the cloud row is in the store");
	if (Object.keys(overrides).length > 0) {
		store.setState({
			sessions: store
				.getState()
				.sessions.map((r) =>
					r.session_id === CANONICAL ? { ...r, ...overrides } : r,
				),
		});
	}
	return store;
};

test("pinning a cloud row sends cloud_sessions.patch with the bare id and keeps the optimistic pin", async () => {
	const ops = withTransport(ok);
	const store = seedCloudRow();
	const ok1 = await store.getState().setSessionPin(CANONICAL, true, {
		title: "Radient Cloud",
	});
	assert.equal(ok1, true);
	const patch = ops.find((o) => o.op === "cloud_sessions.patch");
	assert.ok(patch, "the cloud PATCH op left the store");
	assert.equal(
		patch.sessionId,
		BARE,
		"P4's cloud route takes the bare upstream id",
	);
	assert.equal(patch.pinned, true);
	assert.equal(
		store.getState().sessions.find((r) => r.session_id === CANONICAL)?.pinned,
		true,
		"the row stays pinned after a 2xx",
	);
});

test("unpinning a pinned cloud row is symmetric (PATCH pinned:false)", async () => {
	const ops = withTransport(ok);
	const store = seedCloudRow({ pinned: true });
	const ok1 = await store.getState().setSessionPin(CANONICAL, false);
	assert.equal(ok1, true);
	const patch = ops.find((o) => o.op === "cloud_sessions.patch");
	assert.equal(patch.pinned, false);
	assert.equal(
		store.getState().sessions.find((r) => r.session_id === CANONICAL)?.pinned,
		false,
	);
});

test("a cloud row without a settled pinned field is still pinnable through the cloud op", async () => {
	const ops = withTransport(ok);
	const store = seedCloudRow({ pinned: undefined });
	const ok1 = await store.getState().setSessionPin(CANONICAL, true);
	assert.equal(ok1, true);
	assert.equal(ops.find((o) => o.op === "cloud_sessions.patch")?.pinned, true);
});

test("a refused cloud pin reverts the optimistic row state", async () => {
	withTransport(() => ({
		status: 500,
		body: { error: { code: "internal", message: "nope" } },
	}));
	const store = seedCloudRow({ pinned: false });
	const ok1 = await store.getState().setSessionPin(CANONICAL, true);
	assert.equal(ok1, false);
	assert.equal(
		store.getState().sessions.find((r) => r.session_id === CANONICAL)?.pinned,
		false,
		"the refused pin put the held value back",
	);
});

test("the sidebar's pin guard exempts cloud rows and the menu offers Pin for them", () => {
	const source = readFileSync(
		"src/renderer/src/features/chat/components/chat-sidebar.tsx",
		"utf8",
	);
	assert.match(
		source,
		/if \(row\.pinned === undefined && row\.locality !== "cloud"\) return;/,
		"handleToggleRowPin's undefined-pinned guard no longer swallows a cloud row",
	);
	assert.match(
		source,
		/\{pinsEnabled &&\s*\(activeMenuRow\.pinned !== undefined \|\|\s*activeMenuRow\.locality === "cloud"\) && \(/,
		"the context menu renders Pin for a cloud row whose pinned field is unsettled",
	);
	assert.match(
		source,
		/act === "pin" &&\s*pinsEnabled &&\s*\(row\.pinned !== undefined \|\| row\.locality === "cloud"\)/,
		"the keyboard chord uses the same gate as the menu item",
	);
});
