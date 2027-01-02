/**
 * Wave-1 remediation regressions for PR #2774 (P7 desktop Radient Cloud).
 *
 * Exercises the REAL store send path (`admitChatDraft`) against a REAL local HTTP
 * server speaking P4's wire shapes (bare `_ok` bodies, non-2xx `{error:{...}}`
 * refusals, strict zod request schemas + `desktopEndpoint` routes), real canonical
 * `applyHistoryPage` reduction, literal cross-lane v1 §3.2 SSE byte streams, and
 * the RFC §7.4 C1–C5 refusal/banner mappings.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
if (!globalThis.crypto?.randomUUID) {
	globalThis.crypto = dom.window.crypto;
}
if (!globalThis.File) {
	globalThis.File = dom.window.File;
}

const bundle = await build({
	stdin: {
		contents: [
			'export { parseCloudHistoryPage, applyCloudHistoryPageToState, applyCloudSseFrameToState, CloudSseByteDecoder, createCloudTranscriptState, acceptCloudStreamVersion } from "./src/renderer/src/features/remote-compute/cloud-transcript-stream";',
			'export { applyHistoryPage, EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
			'export { seedPendingSends, discardPendingSends, pendingSendForView } from "./src/renderer/src/shared/hooks/use-canonical-session";',
			'export { resynthesisePendingSend } from "./src/renderer/src/shared/store/canonical-sessions-store";',
			'export { CloudRefusal, cloudRefusalFacts, normalizeCloudCapacity, normalizeCloudSession } from "./src/renderer/src/shared/cloud-types";',
			'export { cloudRefusalView, cloudSessionBannerModel, uploadFailureBody, uploadItemStatusLabel, normalizePublicRepoUrl } from "./src/renderer/src/features/remote-compute/cloud-compute-model";',
			'export { admitChatDraft, resetCloudAccess, useCanonicalSessionsStore, cloudRefusalKey, cloudUploadFlowTiming, cancelCloudUploadAdmission } from "./src/renderer/src/shared/store/canonical-sessions-store";',
			'export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store";',
			'export { canSendPreparedText, supportsPreparation, quotePreparation, reservePreparation } from "./src/renderer/src/features/remote-compute/cloud-prepare";',
			'export { stageCloudUploadFiles, cloudUploadItems, clearQueuedCloudUploads, peekQueuedCloudUploads } from "./src/renderer/src/features/remote-compute/cloud-upload-queue";',
			'export { desktopRequestSchema, desktopEndpoint } from "./src/shared/desktop-contract";',
			'export { useCloudCatalogueSync, cloudKeys, useCloudSessionDetail, useCloudSessionFiles, useCloudSwitchComputeMode, useCloudSessionPatch, useCloudSessionWake, useCloudSessionUpload, useCloudSessionStop } from "./src/renderer/src/features/remote-compute/remote-compute-store";',
			'export { defaultQueryOptions } from "./src/renderer/src/shared/api/query-client";',
			'export { commissionAccountRead, useRadientUserQuery } from "./src/renderer/src/shared/hooks/use-radient-user-query";',
			'export { radientUserKeys, beginRadientAuthorityTransition, beginRadientAuthoritySignOut, settleRadientAuthority, radientAuthorityEpoch } from "./src/renderer/src/shared/hooks/radient-account-authority";',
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
	"./_cloud-remediation-wave1.bundle.mjs",
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const m = await import(bundlePath.href);
const savedTiming = { ...m.cloudUploadFlowTiming };
let server;
let baseUrl;
let currentHandler = async () => ({ status: 200, body: {} });

before(async () => {
	server = http.createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const rawBody = Buffer.concat(chunks).toString("utf8");
		let jsonBody;
		try {
			jsonBody = rawBody ? JSON.parse(rawBody) : undefined;
		} catch {
			jsonBody = rawBody;
		}
		const answer = await currentHandler({
			method: req.method,
			url: req.url,
			body: jsonBody,
		});
		res.statusCode = answer.status ?? 200;
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify(answer.body ?? {}));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	baseUrl = `http://127.0.0.1:${server.address().port}`;

	// Real renderer preload bridge (`window.api.desktop.request` -> `{status, body}`).
	// Runs strict outbound zod schema parsing + real `desktopEndpoint` route mapping
	// and real HTTP over loopback to the stub server above.
	window.api = {
		desktop: {
			request: async (request) => {
				const parsed = m.desktopRequestSchema.parse(request);
				const target = m.desktopEndpoint(parsed);
				const res = await fetch(new URL(target.path, baseUrl), {
					method: target.method,
					headers: target.body ? { "content-type": "application/json" } : {},
					body: target.body ? JSON.stringify(target.body) : undefined,
				});
				const text = await res.text();
				let body;
				try {
					body = JSON.parse(text);
				} catch {
					body = text;
				}
				return { status: res.status, body };
			},
		},
	};

	m.cloudUploadFlowTiming.intervalMs = 5;
	m.cloudUploadFlowTiming.timeoutMs = 1500;
});

after(async () => {
	m.cloudUploadFlowTiming.intervalMs = savedTiming.intervalMs;
	m.cloudUploadFlowTiming.timeoutMs = savedTiming.timeoutMs;
	window.api = undefined;
	if (server) await new Promise((resolve) => server.close(resolve));
	await unlink(bundlePath).catch(() => {});
});

async function mountCatalogue(t, list, probe) {
	const { createElement: h } = await import("react");
	const { createRoot } = await import("react-dom/client");
	const { flushSync } = await import("react-dom");
	const { QueryClient, QueryClientProvider } = await import(
		"@tanstack/react-query"
	);
	const client = new QueryClient({
		// Only shorten retention for teardown. In particular, keep the shipped
		// retry policy: a bare test client never exercises the second dispatch.
		defaultOptions: {
			queries: { ...m.defaultQueryOptions.queries, gcTime: 0 },
			mutations: { ...m.defaultQueryOptions.mutations, gcTime: 0 },
		},
	});
	// The app's profile observer lives as long as the sidebar. Don't garbage
	// collect its synthetic answer while the loopback request is in flight.
	client.setQueryDefaults(m.radientUserKeys.all, {
		gcTime: Number.POSITIVE_INFINITY,
	});
	const root = createRoot(document.createElement("div"));
	const store = m.useCanonicalSessionsStore;
	const original = store.getState();
	const requests = [];
	const devices = [
		{ session_id: "old", locality: "local", title: "Device" },
		{ session_id: "peer", locality: "remote", owner_device: "other" },
	];
	store.setState({
		sessions: devices,
		cloudSummaries: {},
		cloudCatalogueEnabled: true,
	});
	currentHandler = async (req) => {
		requests.push(`${req.method} ${req.url}`);
		if (req.url === "/v1/desktop/cloud-capacity")
			return { body: { enabled: true, offered: true } };
		return list(new URL(req.url, baseUrl));
	};
	function Sync() {
		m.useCloudCatalogueSync();
		probe?.();
		return null;
	}
	function signIn(id) {
		m.beginRadientAuthorityTransition(client);
		m.settleRadientAuthority(client, m.radientAuthorityEpoch(client), id);
		client.setQueryData(m.radientUserKeys.user(), { account: { id } });
	}
	signIn("a");
	flushSync(() => root.render(h(QueryClientProvider, { client }, h(Sync))));
	t.after(() => {
		root.unmount();
		client.clear();
		store.setState(original);
		assert.ok(
			requests.every((r) => r.startsWith("GET ")),
			requests.join(", "),
		);
	});
	return {
		client,
		store,
		signIn,
		devices,
		requests,
		remount: () =>
			flushSync(() =>
				root.render(
					h(QueryClientProvider, { client }, h(Sync, { key: "strip" })),
				),
			),
	};
}

async function eventually(check) {
	const deadline = Date.now() + 10_000;
	while (!check()) {
		assert.ok(Date.now() < deadline, `Timed out: ${check}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

for (const legacy of [null, "cheap", "fast", "invalid"]) {
	test(`Cloud preference: unowned ${legacy} cannot silently select a tier for any account`, async (t) => {
		const key = "lop.preferredCloudMode";
		if (legacy !== null) localStorage.setItem(key, legacy);
		t.after(() => {
			for (const name of [key, `${key}:a`, `${key}:b`])
				localStorage.removeItem(name);
		});
		const { client, store, signIn } = await mountCatalogue(t, () => ({
			body: { sessions: [] },
		}));
		const preferred = () => store.getState().preferredCloudMode;
		const initial = legacy === "cheap" || legacy === "fast" ? null : "fast";
		assert.equal(preferred(), initial);
		assert.equal(localStorage.getItem(key), legacy);
		assert.equal(localStorage.getItem(`${key}:a`), null);
		store.getState().setPreferredCloudMode("cheap");
		const draft = "draft:test-once";
		seedCloudDraft(draft);
		store
			.getState()
			.setDraftComputeTarget(draft, { kind: "cloud", mode: "fast" });
		assert.equal(
			preferred(),
			"cheap",
			"a one-off target is not a preference edit",
		);
		m.beginRadientAuthorityTransition(client);
		assert.equal(preferred(), null);
		store.getState().setPreferredCloudMode("cheap");
		assert.equal(preferred(), null, "unresolved identity cannot save");
		signIn("b");
		assert.equal(preferred(), initial);
		store.getState().setPreferredCloudMode("fast");
		signIn("a");
		assert.equal(preferred(), "cheap");
		signIn("b");
		assert.equal(preferred(), "fast");
		assert.equal(localStorage.getItem(`${key}:b`), "fast");
	});
}

test("a failed preference write and later recovery never attribute the old device key", async (t) => {
	const key = "lop.preferredCloudMode";
	localStorage.setItem(key, "cheap");
	t.after(() => {
		localStorage.removeItem(key);
		localStorage.removeItem(`${key}:a`);
	});
	const proto = Object.getPrototypeOf(localStorage);
	const set = proto.setItem;
	const blocked = t.mock.method(proto, "setItem", function (name, value) {
		if (name.startsWith(`${key}:`)) throw new Error("quota");
		return set.call(this, name, value);
	});
	const { store, signIn } = await mountCatalogue(t, () => ({
		body: { sessions: [] },
	}));
	assert.equal(store.getState().preferredCloudMode, null);
	store.getState().setPreferredCloudMode("cheap");
	assert.equal(store.getState().preferredCloudMode, "cheap");
	assert.equal(localStorage.getItem(`${key}:a`), null);
	blocked.mock.restore();
	store.getState().setPreferredCloudMode("fast");
	signIn("b");
	assert.equal(store.getState().preferredCloudMode, null);
	signIn("a");
	assert.equal(store.getState().preferredCloudMode, "fast");
	assert.equal(localStorage.getItem(key), "cheap");
});

test("catalogue follows creation cursors for old active rows without duplicating local or peer rows", async (t) => {
	const { store, requests, devices } = await mountCatalogue(
		t,
		({ searchParams }) => {
			const limit = Number(searchParams.get("limit"));
			return searchParams.has("cursor")
				? {
						body: {
							summaries: [
								{
									session_id: "old",
									title: "Phone",
									turn_running: true,
									pinned: true,
								},
							],
						},
					}
				: {
						body: {
							summaries: Array.from({ length: limit }, (_, i) => ({
								session_id: `new${i}`,
							})),
							next_cursor: "next+page",
						},
					};
		},
	);
	await eventually(() => store.getState().cloudSummaries["cloud:new0"]);
	const { sessions, cloudSummaries } = store.getState();
	assert.equal(cloudSummaries["cloud:old"]?.busy, true, requests.join(", "));
	assert.equal(cloudSummaries["cloud:old"].pinned, true);
	assert.deepEqual(sessions.slice(0, 2), devices);
	assert.equal(sessions.length, 103);
	assert.equal(
		new Set(sessions.map((row) => row.session_id)).size,
		sessions.length,
	);
});

test("catalogue clears on sign-out even while the previous account query is retained", async (t) => {
	const { store, client, devices } = await mountCatalogue(t, () => ({
		body: { sessions: [{ session_id: "private" }] },
	}));
	await eventually(() => store.getState().cloudSummaries["cloud:private"]);
	m.beginRadientAuthoritySignOut(client);
	assert.deepEqual(store.getState().sessions, devices);
	assert.deepEqual(store.getState().cloudSummaries, {});
});

test("catalogue coalesces focus reads, resumes beyond its budget, and only prunes on a complete walk", async (t) => {
	let mode = "large";
	const pages = [];
	const { store, client } = await mountCatalogue(t, ({ searchParams }) => {
		const page = Number(searchParams.get("cursor") ?? 1);
		pages.push(page);
		if (mode === "invalid")
			return { body: { sessions: [{ session_id: "updated" }, {}] } };
		if (mode === "cycle")
			return {
				body: { summaries: [{ session_id: "duplicate" }], next_cursor: "2" },
			};
		if (mode === "denied") return { status: 403 };
		if (mode === "empty") return { body: { sessions: [] } };
		return {
			body: {
				summaries: [{ session_id: `page${page}` }],
				next_cursor: page === 6 ? null : String(page + 1),
			},
		};
	});
	const rows = () => store.getState().cloudSummaries;
	await eventually(() => rows()["cloud:page5"]);
	assert.deepEqual(pages, [1, 2, 3, 4, 5]);
	const filter = { queryKey: m.cloudKeys.sessions };
	await client.invalidateQueries({ ...filter, refetchType: "none" });
	client.getQueryCache().onFocus();
	client.getQueryCache().onFocus();
	await eventually(() => rows()["cloud:page6"]);
	assert.deepEqual(pages.slice(5), [1, 6]);
	assert.equal(Object.keys(rows()).length, 6);
	mode = "cycle";
	await client.refetchQueries(filter);
	await eventually(() => rows()["cloud:duplicate"]);
	assert.deepEqual(pages.slice(7), [1, 2]);
	assert.equal(Object.keys(rows()).length, 7);
	mode = "invalid";
	await client.refetchQueries(filter);
	await eventually(() => rows()["cloud:updated"]);
	assert.equal(Object.keys(rows()).length, 8);
	mode = "empty";
	await client.refetchQueries(filter);
	await eventually(() => !Object.keys(rows()).length);
	assert.ok(store.getState().cloudCatalogueEnabled);
	mode = "large";
	await client.refetchQueries(filter);
	await eventually(() => rows()["cloud:page1"]);
	mode = "denied";
	await client.refetchQueries(filter);
	await eventually(() => !store.getState().cloudCatalogueEnabled);
	assert.deepEqual(rows(), {});
});

test("catalogue fences late dedicated and merged answers across account and credential changes", async (t) => {
	const delayed = Promise.withResolvers();
	t.after(() => delayed.resolve());
	let phase = "a";
	const { store, client, signIn, requests } = await mountCatalogue(
		t,
		async ({ pathname }) => {
			const owner = phase;
			if (owner === "a") await delayed.promise;
			if (pathname === "/v1/desktop/sessions")
				return {
					body: {
						sessions: [
							{ id: "device", mtime: 1, name: "Here" },
							{ id: `cloud:merged_${owner}`, mtime: 1, name: "Merged" },
						],
					},
				};
			return {
				body: {
					sessions: [{ session_id: owner }],
					next_cursor: owner === "a" ? "stale" : null,
				},
			};
		},
	);
	const merged = store.getState().fetchSessions();
	await eventually(() => requests.length === 3);
	assert.ok(!requests.some((r) => r.includes("include_cloud")));
	phase = "b";
	signIn("b");
	await eventually(() => store.getState().cloudSummaries["cloud:b"]);
	delayed.resolve();
	await merged;
	assert.ok(
		store.getState().sessions.some((row) => row.session_id === "device"),
	);
	await store.getState().fetchSessions();
	assert.ok(requests.some((r) => r.includes("include_cloud=false")));
	assert.ok(!requests.some((r) => r.includes("cursor=stale")));
	assert.deepEqual(
		store
			.getState()
			.sessions.filter((r) => r.locality === "cloud")
			.map((r) => r.session_id),
		["cloud:b"],
	);
	phase = "b_rotated";
	signIn("b");
	assert.deepEqual(store.getState().cloudSummaries, {});
	await eventually(() => store.getState().cloudSummaries["cloud:b_rotated"]);
	assert.equal(
		client.getQueriesData({ queryKey: m.cloudKeys.sessions }).length,
		1,
	);
});

test("catalogue falls back to a same-account merged page on a legacy daemon", async (t) => {
	const { store, requests, client } = await mountCatalogue(t, ({ pathname }) =>
		pathname === "/v1/desktop/sessions"
			? {
					body: {
						sessions: [
							{ id: "cloud:legacy", name: "Legacy", mtime: 1_780_000_000_000 },
						],
					},
				}
			: { status: 404 },
	);
	await eventually(
		() =>
			client
				.getQueryCache()
				.find({ queryKey: m.cloudKeys.sessions, exact: false })?.state
				.status === "error",
	);
	await store.getState().fetchSessions();
	assert.ok(!requests.some((r) => r.includes("include_cloud")));
	assert.equal(store.getState().sessions[0]?.session_id, "cloud:legacy");
	assert.equal(
		store.getState().sessions[0]?.updated_at,
		0,
		"a legacy mtime alone is not activity",
	);
	m.beginRadientAuthoritySignOut(client);
	await store.getState().fetchSessions();
	assert.deepEqual(store.getState().sessions, []);
});

test("catalogue retains mixed-page clocks only within one account and accepts real corrections", async (t) => {
	const born = 1_793_334_660;
	const old = 1_793_507_460;
	const turn = 1_793_595_620;
	let clocks;
	const { store, client, signIn } = await mountCatalogue(t, ({ pathname }) =>
		pathname === "/v1/desktop/sessions"
			? {
					body: {
						sessions: [
							{ id: "cloud:legacy", name: "Legacy", ...clocks },
							{ id: "local", name: "Here", mtime: 123 },
						],
					},
				}
			: { status: 404 },
	);
	const ready = () =>
		eventually(
			() =>
				client
					.getQueryCache()
					.find({ queryKey: m.cloudKeys.sessions, exact: false })?.state
					.status === "error",
		);
	const read = async (patch) => {
		clocks = patch;
		await store.getState().fetchSessions();
		const rows = store.getState().sessionsById;
		assert.equal(rows.local.updated_at, 123);
		const row = rows["cloud:legacy"];
		return [row.created_at, row.updated_at];
	};
	await ready();
	const activity = (at) => ({
		mtime: turn,
		conversation_activity_at: new Date(at * 1000).toISOString(),
	});
	assert.deepEqual(
		await read({
			created_at: born * 1000,
			mtime: turn,
			last_activity_at: turn,
		}),
		[born, born],
	);
	assert.deepEqual(await read({ created_at: born, ...activity(old) }), [
		born,
		old,
	]);
	assert.deepEqual(await read({ mtime: turn }), [born, old]);
	assert.deepEqual(await read(activity(turn)), [born, turn]);
	assert.deepEqual(await read({ mtime: 0 }), [born, turn]);
	assert.deepEqual(await read(activity(old)), [born, old]);
	signIn("other");
	await ready();
	assert.deepEqual(await read({ mtime: 0 }), [0, 0]);
});

for (const action of ["send", "mixed correction"])
	test(`a delayed dedicated retry cannot roll back a mixed-only ${action}`, async (t) => {
		const id = "cloud:mixed";
		const at = 1_700_000_000;
		let clock = at + 123;
		const proof = (seconds) => ({
			conversation_activity_at: new Date(seconds * 1000).toISOString(),
		});
		const entered = Promise.withResolvers();
		const held = Promise.withResolvers();
		let retry = false;
		const { client, store } = await mountCatalogue(t, ({ pathname }) => {
			if (pathname.endsWith("/sessions"))
				return {
					body: {
						sessions: [
							{
								id,
								name: "Fixture",
								locality: "cloud",
								created_at: at,
								mtime: at + 86400,
								...proof(clock),
							},
						],
					},
				};
			if (!retry) return { status: 503 };
			entered.resolve();
			return held.promise;
		});
		await eventually(
			() =>
				client
					.getQueryCache()
					.find({ queryKey: m.cloudKeys.sessions, exact: false })?.state
					.status === "error" && !client.isFetching(),
		);
		await store.getState().fetchSessions();
		const row = () => store.getState().sessionsById[id];
		assert.equal(row().updated_at, at + 123);
		assert.equal(store.getState().cloudSummaries[id], undefined);
		const previous = currentHandler;
		currentHandler = async (req) =>
			req.method === "POST"
				? { status: 202, body: { accepted: true } }
				: previous(req);
		retry = true;
		const pending = client.refetchQueries({ queryKey: m.cloudKeys.sessions });
		await entered.promise;
		if (action === "send") {
			assert.equal(
				await m.admitChatDraft(`send:${id}`, sendInput("fixture"), id),
				id,
			);
			assert.ok(row().updated_at > clock);
			m.discardPendingSends(id);
		} else {
			clock = at + 45;
			await store.getState().fetchSessions();
			assert.equal(row().updated_at, clock);
		}
		const winning = row().updated_at;
		held.resolve({
			body: { summaries: [{ session_id: "mixed", ...proof(at + 123) }] },
		});
		await pending;
		assert.equal(row().updated_at, winning);
	});

test("catalogue keeps generated and manual titles through empty detail reads", () => {
	const store = m.useCanonicalSessionsStore;
	const original = store.getState();
	try {
		for (const title of ["First prompt", "My manual rename"]) {
			for (const next of [title, ""]) {
				store
					.getState()
					.settleCloudCatalogue([
						m.normalizeCloudSession({ session_id: "old", title: next }),
					]);
			}
			assert.equal(store.getState().cloudSummaries["cloud:old"].title, title);
			assert.equal(
				store.getState().sessions.find((r) => r.session_id === "cloud:old")
					.title,
				title,
			);
		}
	} finally {
		store.setState(original);
	}
});

for (const point of ["create", "ready", "upload", "steer"]) {
	test(`account switch during ${point} clears the active pane and stops every remaining admission`, async (t) => {
		const { store, signIn } = await mountCatalogue(t, () => ({
			body: { sessions: [{ session_id: "active" }] },
		}));
		await eventually(() => store.getState().cloudSummaries["cloud:active"]);
		const key = "draft:private";
		const id = "cloud:active";
		seedCloudDraft(key, point === "create" ? {} : { sessionId: id });
		store.setState({ activeSessionId: id });
		if (point !== "steer")
			m.stageCloudUploadFiles(key, [new File(["private"], "account-a.txt")]);
		const seen = [];
		const gone = Promise.withResolvers();
		const release = Promise.withResolvers();
		t.after(() => release.resolve());
		currentHandler = async ({ method, url }) => {
			if (method === "GET" && !url.endsWith("/active"))
				return { body: { sessions: [] } };
			const stage =
				method === "GET"
					? "ready"
					: url.endsWith("/cloud-sessions")
						? "create"
						: url.includes("upload") || url.includes("files")
							? "upload"
							: "steer";
			seen.push(stage);
			if (stage === point) {
				gone.resolve();
				await release.promise;
			}
			return {
				body:
					stage === "create" || stage === "ready"
						? summaryWire("active", "running")
						: { ok: true },
			};
		};
		const sending = m.admitChatDraft(key, sendInput("PRIVATE_A"));
		await Promise.race([
			gone.promise,
			sending.then(() => assert.fail(`did not reach ${point}: ${seen}`)),
		]);
		assert.ok(m.pendingSendForView(id) || m.pendingSendForView(key));
		signIn("b");
		release.resolve();
		assert.equal(await sending, null);
		assert.equal(seen.at(-1), point);
		assert.equal(store.getState().activeSessionId, null);
		assert.equal(store.getState().drafts[key], undefined);
		assert.equal(m.pendingSendForView(id), null);
		assert.equal(m.pendingSendForView(key), null);
		assert.equal(m.cloudUploadItems(key).length, 0);
	});
}

test("fresh heads survive failing tails; invalid saved cursors restart without dismissing retained rows", async (t) => {
	let mode = "start";
	const pages = [];
	const { store, client } = await mountCatalogue(t, ({ searchParams }) => {
		const cursor = searchParams.get("cursor");
		pages.push(cursor);
		if (cursor && mode !== "start")
			return { status: mode === "reject" ? 422 : 503 };
		return {
			body: {
				sessions: [{ session_id: cursor || mode }],
				next_cursor: String(Number(cursor ?? 1) + 1),
			},
		};
	});
	const rows = () => store.getState().cloudSummaries;
	await eventually(() => rows()["cloud:5"]);
	const refresh = () =>
		client.refetchQueries({ queryKey: m.cloudKeys.sessions });
	mode = "reject";
	await refresh();
	assert.equal(pages.at(-1), "6");
	mode = "fresh";
	await refresh();
	assert.equal(pages.at(-1), "2");
	assert.ok(
		rows()["cloud:5"] && rows()["cloud:fresh"] && rows()["cloud:reject"],
	);
});

test("only new network results reconcile the store, including identical successful pages", async (t) => {
	const { client, store, remount } = await mountCatalogue(t, () => ({
		body: { sessions: [{ session_id: "same", title: "Manual", pinned: true }] },
	}));
	const rows = () => store.getState().cloudSummaries;
	await eventually(() => rows()["cloud:same"]);
	const settle = (...items) =>
		store.getState().settleCloudCatalogue(items.map(m.normalizeCloudSession));
	settle({ session_id: "new" });
	remount();
	assert.ok(rows()["cloud:new"]);
	settle({ session_id: "same", title: "stale", pinned: false });
	await client.refetchQueries({ queryKey: m.cloudKeys.sessions });
	assert.equal(rows()["cloud:same"].title, "Manual");
	assert.equal(rows()["cloud:same"].pinned, true);
	assert.equal(rows()["cloud:new"], undefined);
});

test("first dedicated blank summary preserves a same-owner merged title", () => {
	const store = m.useCanonicalSessionsStore;
	const before = store.getState();
	try {
		store.setState({
			sessions: [
				{
					session_id: "cloud:legacy",
					title: "Launch notes",
					locality: "cloud",
					pinned: true,
				},
			],
			cloudSummaries: {},
		});
		store.getState().settleCloudCatalogue(
			[
				m.normalizeCloudSession({
					session_id: "legacy",
					title: "",
					pinned: true,
				}),
			],
			{ complete: true },
		);
		assert.equal(store.getState().sessions[0].title, "Launch notes");
		assert.equal(
			store.getState().cloudSummaries["cloud:legacy"].title,
			"Launch notes",
		);
	} finally {
		store.setState(before);
	}
});

test("a delayed detail and a remounted cache cannot undo a newer list correction", async (t) => {
	const id = "cloud:active";
	const at = 1_790_000_000;
	const raw = (seconds) => ({
		session_id: "active",
		status: "running",
		conversation_activity_at: new Date(seconds * 1000).toISOString(),
	});
	let detail;
	let release;
	const entered = Promise.withResolvers();
	const { client, store, remount } = await mountCatalogue(
		t,
		({ pathname }) => {
			if (pathname.endsWith("cloud-sessions"))
				return { body: { sessions: [raw(at)] } };
			if (release) entered.resolve();
			return release?.promise ?? { body: raw(at) };
		},
		() => {
			detail = m.useCloudSessionDetail("active", true);
		},
	);
	const clock = () => store.getState().sessionsById[id]?.updated_at;
	await eventually(() => clock() === at && detail.data && !client.isFetching());
	const refresh = () =>
		client.refetchQueries({ queryKey: m.cloudKeys.session("active") });
	release = Promise.withResolvers();
	const pending = refresh();
	await entered.promise;
	store
		.getState()
		.settleCloudCatalogue([m.normalizeCloudSession(raw(at - 3600))]);
	release.resolve({ body: raw(at + 120) });
	await pending;
	remount();
	assert.equal(clock(), at - 3600);
	release = null;
	await refresh();
	assert.equal(clock(), at);
});

test("the detail and file hooks discard private values on 403 even if a retry then fails transiently", async (t) => {
	let status = 200;
	let latest;
	const { client } = await mountCatalogue(
		t,
		({ pathname }) => {
			if (pathname.endsWith("cloud-sessions"))
				return { body: { sessions: [] } };
			if (status !== 200) return { status };
			return {
				body: pathname.endsWith("/files")
					? { files: ["PRIVATE.txt"] }
					: { session_id: "active", title: "PRIVATE" },
			};
		},
		() => {
			latest = [
				m.useCloudSessionDetail("active", true),
				m.useCloudSessionFiles("active", true),
			];
		},
	);
	await eventually(
		() =>
			latest[0].data?.title === "PRIVATE" &&
			latest[1].data?.[0]?.path === "PRIVATE.txt",
	);
	for (status of [403, 503]) {
		await client.refetchQueries({ queryKey: m.cloudKeys.sessions });
		await eventually(() => latest.every((q) => q.error?.status === status));
		assert.equal(latest[0].data?.title, undefined);
		assert.equal(latest[1].data?.length ?? 0, 0);
	}
});

const switchInput = {
	sessionId: "active",
	targetMode: "fast",
	wakeNow: true,
	currentStatus: "sleeping",
};

async function mountCloudActions(t) {
	let actions;
	const { client, store } = await mountCatalogue(
		t,
		() => ({ body: { sessions: [{ session_id: "active" }] } }),
		() => {
			actions = {
				switch: m.useCloudSwitchComputeMode(),
				patch: m.useCloudSessionPatch(),
				wake: m.useCloudSessionWake(),
				stop: m.useCloudSessionStop(),
				upload: m.useCloudSessionUpload(),
			};
		},
	);
	await eventually(() => store.getState().cloudSummaries["cloud:active"]);
	async function changeAccount(id) {
		await m.commissionAccountRead(client);
		m.settleRadientAuthority(client, m.radientAuthorityEpoch(client), id);
		client.setQueryData(m.radientUserKeys.user(), { account: { id } });
		await eventually(() => store.getState().cloudSummaries["cloud:active"]);
	}
	return { actions: () => actions, changeAccount, client };
}

for (const bStatus of [200, 403]) {
	test(`held compute PATCH cannot retry or wake as B (B would return ${bStatus})`, async (t) => {
		const { actions, changeAccount } = await mountCloudActions(t);
		const writes = [];
		const held = Promise.withResolvers();
		const release = Promise.withResolvers();
		t.after(() => release.resolve());
		let account = "a";
		currentHandler = async ({ method }) => {
			if (method === "GET")
				return { body: { sessions: [{ session_id: "active" }] } };
			writes.push(`${account}:${method}`);
			if (account === "b")
				return { status: bStatus, body: { ok: bStatus === 200 } };
			held.resolve();
			await release.promise;
			return { body: { ok: true } };
		};
		const pending = actions().switch.mutateAsync(switchInput);
		await Promise.race([
			held.promise,
			pending.then(() => assert.fail("expected held PATCH")),
		]);
		account = "b";
		await changeAccount("b");
		release.resolve();
		const outcome = await Promise.allSettled([pending]);
		assert.deepEqual(writes, ["a:PATCH"]);
		assert.equal(outcome[0].status, "rejected");
	});
}

test("Cloud actions use the invoking generation even before their first dispatch", async (t) => {
	const { actions, changeAccount } = await mountCloudActions(t);
	const writes = [];
	currentHandler = async ({ method }) => {
		if (method === "GET")
			return { body: { sessions: [{ session_id: "active" }] } };
		writes.push(method);
		return { body: { ok: true } };
	};
	const a = actions();
	const pending = Promise.allSettled([
		a.switch.mutateAsync(switchInput),
		a.patch.mutateAsync({ sessionId: "active", title: "A only" }),
		a.wake.mutateAsync("active"),
		a.stop.mutateAsync({ sessionId: "active", mode: "interrupt" }),
		a.upload.mutateAsync({
			sessionId: "active",
			path: "doc.txt",
			contentBase64: "YQ==",
		}),
	]);
	await changeAccount("b");
	assert.ok((await pending).every((result) => result.status === "rejected"));
	// Even a callback retained by an old pane cannot use the new observer.
	await assert.rejects(a.wake.mutateAsync("active"));
	assert.deepEqual(writes, []);
	// A fresh B action still works after the stale attempts have retired.
	assert.equal(await actions().switch.mutateAsync(switchInput), "woke");
	assert.deepEqual(writes, ["PATCH", "POST"]);
});

test("Cloud mutation callbacks and retries stay on the originating credential", async (t) => {
	const { actions, changeAccount } = await mountCloudActions(t);
	const writes = [];
	currentHandler = async ({ method }) => {
		if (method === "GET")
			return { body: { sessions: [{ session_id: "active" }] } };
		writes.push(method);
		return { status: 503, body: { error: { code: "capacity_unavailable" } } };
	};
	const old = actions().wake;
	await changeAccount("a");
	await assert.rejects(old.mutateAsync("active"));
	assert.deepEqual(writes, []);
	const result = Promise.withResolvers();
	actions().wake.mutate("active", {
		onSuccess: () => result.reject(new Error("unexpected success")),
		onError: (error, id) => result.resolve([error.status, id]),
	});
	assert.deepEqual(await result.promise, [503, "active"]);
	assert.deepEqual(writes, ["POST"]);
});

test("a list denial on the tail invalidates all private data before a same-account empty grant", async (t) => {
	let phase = "start";
	const { store, client } = await mountCatalogue(t, ({ searchParams }) => {
		if (phase === "denied" && searchParams.has("cursor"))
			return { status: 403 };
		return {
			body: {
				sessions: phase === "empty" ? [] : [{ session_id: "private" }],
				next_cursor: phase === "denied" ? "tail" : null,
			},
		};
	});
	await eventually(() => store.getState().cloudSummaries["cloud:private"]);
	const start = store.getState().cloudAccessGeneration;
	store.setState({ activeSessionId: "cloud:private" });
	phase = "denied";
	await client.refetchQueries({ queryKey: m.cloudKeys.sessions });
	assert.equal(store.getState().cloudCatalogueEnabled, false);
	assert.equal(store.getState().activeSessionId, null);
	assert.ok(store.getState().cloudAccessGeneration > start);
	phase = "empty";
	await client.refetchQueries({ queryKey: m.cloudKeys.sessions });
	assert.ok(store.getState().cloudCatalogueEnabled);
	assert.deepEqual(store.getState().cloudSummaries, {});
});

// Exercise paid preparation over the same desktop schema -> HTTP -> canonical
// store path as ordinary Cloud. An unrecognized request fails the call ledger.
function paidFixture(t, mode = "fast") {
	const store = m.useCanonicalSessionsStore;
	const original = store.getState();
	const key = `draft:${crypto.randomUUID()}`;
	const account_id = "account-fixture";
	const model = {
		provider: "radient",
		model_id: "vendor/text",
		reasoning_effort: null,
	};
	m.resetCloudAccess("fixture", true, account_id);
	seedCloudDraft(key, { model, computeTarget: { kind: "cloud", mode } });
	const price = "0.130290000001";
	const capacity = (rate) =>
		m.normalizeCloudCapacity({
			funded: true,
			compute_modes: [{ id: mode, ready: true, price_usd_per_hour: rate }],
		});
	store.setState({
		activeDraftKey: key,
		cloudCreateCapacity: capacity(price),
		fetchSessions: async () => {},
	});
	const selection = { account_id, compute_mode: mode, model: model.model_id };
	const session_id = "ab".repeat(16);
	const quote = {
		...selection,
		version: 1,
		approval: "opaque-approval",
		price_usd_per_hour: price,
		idle_timeout_seconds: mode === "fast" ? 1800 : 600,
		prepare_policy: {
			version: 1,
			draft_idle_seconds: 300,
			minimum_billable_seconds: 60,
			hold_horizon_seconds: 7200,
		},
	};
	const draft = {
		...selection,
		version: 1,
		session_id,
		status: "provisioning",
		receipt: "opaque-receipt",
	};
	const ack = {
		version: 1,
		session_id,
		accepted: true,
		status: "provisioning",
		command_id: crypto.randomUUID(),
		queued: true,
	};
	const calls = [];
	const base = "/v1/desktop/cloud-prepare/v1";
	const replies = {
		"": { body: { version: 1 } },
		"/quote": { body: quote },
		"/reserve": { status: 202, body: draft },
		"/send": { body: ack },
	};
	currentHandler = async ({ method, url, body }) => {
		const path = url.startsWith(base) ? url.slice(base.length) : url;
		calls.push([method, path, body]);
		return replies[path] ?? { status: 404 };
	};
	t.after(() => {
		m.clearQueuedCloudUploads(key);
		m.discardPendingSends({ cloud: true });
		store.setState(original);
	});
	return {
		store,
		key,
		model,
		selection,
		quote,
		draft,
		ack,
		replies,
		calls,
		capacity,
		paid: () => store.getState().drafts[key]?.cloudPreparation,
	};
}

for (const mode of ["cheap", "fast"])
	test(`paid ${mode}: explicit reserve then immediate byte-exact first prompt while provisioning`, async (t) => {
		const { store, key, selection, quote, draft, calls, paid } = paidFixture(
			t,
			mode,
		);
		assert.equal(await m.supportsPreparation(), true);
		const offer = await m.quotePreparation(key);
		assert.deepEqual(calls, [
			["GET", "", undefined],
			["POST", "/quote", selection],
		]);
		assert.deepEqual(offer.quote, quote);
		assert.equal(paid(), undefined);
		await Promise.all([
			m.reservePreparation(offer),
			m.reservePreparation(offer),
		]);
		assert.equal(paid().phase, "prepared");
		store.getState().setDraftComputeTarget(key, null);
		store.getState().setDraftPeer(key, "other");
		store.getState().setDraftModel(key, null);
		assert.equal(await m.quotePreparation(key), null);
		const saved = JSON.stringify(
			store.persist.getOptions().partialize(store.getState()),
		);
		assert.ok(
			!saved.includes(quote.approval) &&
				!saved.includes(draft.receipt) &&
				saved.includes('"phase":"lost"'),
		);
		const text = "  exact bytes\n東京  ";
		store.setState({ cloudCreateCapacity: null });
		const send = () => m.admitChatDraft(key, sendInput(text));
		const id = `cloud:${draft.session_id}`;
		assert.deepEqual(await Promise.all([send(), send()]), [id, null]);
		assert.equal(store.getState().activeSessionId, id);
		assert.equal(store.getState().cloudSummaries[id].computeMode, mode);
		assert.deepEqual(calls.slice(2), [
			["POST", "/reserve", { quote, confirmed: true }],
			["POST", "/send", { draft, text }],
		]);
	});

test("paid draft: lost responses retain the identical quote, receipt and first text; conflicts never create or wake", async (t) => {
	const { key, calls, paid, replies, draft, ack } = paidFixture(t);
	const offer = await m.quotePreparation(key);
	replies["/reserve"] = { status: 502 };
	await m.reservePreparation(offer);
	assert.equal(paid().phase, "reserve_unknown");
	const send = (text) => m.admitChatDraft(key, sendInput(text));
	assert.equal(await send("before receipt"), null);
	await m.reservePreparation(offer);
	replies["/reserve"] = { status: 202, body: draft };
	await m.reservePreparation(paid());
	assert.deepEqual(calls[1], calls[2]);
	replies["/send"] = { body: { ...ack, session_id: "cd".repeat(16) } };
	assert.equal(await send("hello "), null);
	assert.equal(paid().phase, "send_unknown");
	assert.equal(await send("hello"), null);
	replies["/send"] = { status: 409 };
	assert.equal(await send("hello "), null);
	assert.equal(paid().phase, "stale");
	assert.equal(await send("hello "), null);
	assert.deepEqual(calls[3], calls[4]);
	assert.equal(calls.length, 5);
});

test("paid offer: exact version, account, policy, model and price; revalidate selection before charging", async (t) => {
	const { store, key, model, quote, replies, calls, capacity } = paidFixture(t);
	for (const r of [
		{ status: 404 },
		{ body: { version: 2 } },
		{ body: { version: 1, extra: true } },
	]) {
		replies[""] = r;
		assert.equal(await m.supportsPreparation(), false);
	}
	for (const change of [
		{ account_id: "other" },
		{ prepare_policy: {} },
		{ price_usd_per_hour: "0" },
		{ price_usd_per_hour: 0.13 },
		{ idle_timeout_seconds: 10 },
		{ version: 2 },
		{ compute_mode: "cheap" },
		{ model: "other" },
	]) {
		replies["/quote"] = { body: { ...quote, ...change } };
		assert.equal(await m.quotePreparation(key), null);
	}
	replies["/quote"] = { body: quote };
	const offer = await m.quotePreparation(key);
	store.setState({ cloudCreateCapacity: capacity("0.131") });
	await m.reservePreparation(offer);
	store.setState({ cloudCreateCapacity: capacity(quote.price_usd_per_hour) });
	for (const patch of [
		{ model_id: "auto" },
		{ provider: "local" },
		{ reasoning_effort: "high" },
		{ fast_mode: true },
	]) {
		store.getState().setDraftModel(key, { ...model, ...patch });
		assert.equal(await m.quotePreparation(key), null);
	}
	store.getState().setDraftModel(key, model);
	await m.reservePreparation(offer);
	store
		.getState()
		.updateDraft(key, { cloudRepoUrl: "https://example.org/repo" });
	assert.equal(await m.quotePreparation(key), null);
	assert.equal(calls.length, 12);
});

test("paid Send: reject non-text, oversized prompts and account changes at the mutation boundary", async (t) => {
	const { key, store, calls, paid } = paidFixture(t);
	await m.reservePreparation(await m.quotePreparation(key));
	for (const patch of [
		{ attachments: ["x"] },
		{ images: [{}] },
		{ files: [{}] },
		{ text: " " },
		{ text: "界".repeat(11000) },
		{ mode: "steer" },
		{ delivery: "queue" },
	]) {
		assert.equal(
			await m.admitChatDraft(key, { ...sendInput("text"), ...patch }),
			null,
		);
	}
	assert.equal(
		await m.admitChatDraft(
			key,
			sendInput("text"),
			undefined,
			undefined,
			async () => "expand",
		),
		null,
	);
	m.stageCloudUploadFiles(key, [new File(["x"], "x")]);
	assert.equal(await m.admitChatDraft(key, sendInput("text")), null);
	m.clearQueuedCloudUploads(key);
	assert.equal(calls.length, 2);
	const sending = m.admitChatDraft(key, sendInput("text"));
	assert.equal(paid().phase, "sending");
	m.resetCloudAccess("new-generation", true, "other");
	assert.equal(await sending, null);
	assert.equal(paid(), undefined);
	assert.deepEqual(store.getState().cloudSummaries, {});
});

test("paid reserve: a mismatched receipt cannot authorize Send or escape through undo", async (t) => {
	const { key, store, calls, paid, replies, draft } = paidFixture(t);
	const offer = await m.quotePreparation(key);
	replies["/reserve"] = {
		status: 202,
		body: { ...draft, account_id: "other" },
	};
	await m.reservePreparation(offer);
	assert.equal(paid().phase, "reserve_unknown");
	assert.equal(await m.admitChatDraft(key, sendInput("text")), null);
	replies["/reserve"] = { status: 202, body: draft };
	const attempt = m.reservePreparation(paid());
	store.getState().discardDraft(key);
	await attempt;
	store.getState().restoreDraftsUndo();
	assert.equal(paid().phase, "reserve_unknown");
	store.getState().discardDraft(key);
	m.resetCloudAccess("new-generation", true, "other");
	store.getState().restoreDraftsUndo();
	assert.equal(paid(), undefined);
	assert.equal(calls.length, 3);
});

test("paid protocol: wrong success status and result wrappers never prove acceptance", async (t) => {
	const { key, draft, ack, replies, paid, calls } = paidFixture(t);
	for (const answer of [
		{ status: 202, body: { version: 1 } },
		{ body: { result: { version: 1 } } },
	]) {
		replies[""] = answer;
		assert.equal(await m.supportsPreparation(), false);
	}
	const offer = await m.quotePreparation(key);
	for (const answer of [
		{ status: 200, body: draft },
		{ status: 202, body: { result: draft } },
	]) {
		replies["/reserve"] = answer;
		await m.reservePreparation(paid() ?? offer);
		assert.equal(paid().phase, "reserve_unknown");
	}
	replies["/reserve"] = { status: 202, body: draft };
	await m.reservePreparation(paid());
	for (const answer of [
		{ status: 202, body: ack },
		{ body: { result: ack } },
	]) {
		replies["/send"] = answer;
		assert.equal(await m.admitChatDraft(key, sendInput("first")), null);
		assert.equal(paid().phase, "send_unknown");
	}
	assert.deepEqual(calls.at(-1), calls.at(-2));
});

for (const reason of [
	"hibernated",
	"deleting",
	"removed",
	"delete",
	"removed during Undo",
]) {
	test(`paid receipt stays invalid after ${reason}, even when the session returns`, async (t) => {
		const { key, store, draft, calls, replies, paid } = paidFixture(t);
		const {
			settleCloudCatalogue,
			discardDraft,
			restoreDraftsUndo,
			deleteSession,
		} = store.getState();
		const id = `cloud:${draft.session_id}`;
		const row = (status) => m.normalizeCloudSession({ ...draft, status });
		await m.reservePreparation(await m.quotePreparation(key));
		settleCloudCatalogue([], { complete: false });
		assert.equal(paid().phase, "prepared");
		settleCloudCatalogue([row("running")]);
		assert.equal(m.canSendPreparedText(paid(), "first"), true);
		if (reason === "removed during Undo") discardDraft(key);
		if (reason === "delete") {
			replies[`/v1/desktop/cloud-sessions/${draft.session_id}`] = { body: {} };
			assert.equal((await deleteSession(id)).ok, true);
		} else if (reason.startsWith("removed"))
			settleCloudCatalogue([], { complete: true });
		else settleCloudCatalogue([row(reason)]);
		settleCloudCatalogue([row("running")]);
		if (reason === "removed during Undo") restoreDraftsUndo();
		assert.equal(paid().phase, "stale");
		assert.equal(m.canSendPreparedText(paid(), "first"), false);
		assert.equal(await m.admitChatDraft(key, sendInput("first")), null);
		assert.deepEqual(
			calls.filter(([method]) => method === "POST").map(([, path]) => path),
			["/quote", "/reserve"],
		);
	});
}

test("paid receipt: removal during an unconfirmed Send preserves only exact reconciliation", async (t) => {
	const { key, store, ack, calls, replies, paid } = paidFixture(t);
	await m.reservePreparation(await m.quotePreparation(key));
	replies["/send"] = { status: 502 };
	let press = 1_790_000_000_000;
	t.mock.method(Date, "now", () => press);
	const attempt = m.admitChatDraft(key, sendInput("first "));
	store.getState().settleCloudCatalogue([], { complete: true });
	assert.equal(await attempt, null);
	assert.equal(paid().phase, "send_unknown");
	assert.equal(m.canSendPreparedText(paid(), "first"), false);
	assert.equal(await m.admitChatDraft(key, sendInput("first")), null);
	press += 120000;
	replies["/send"] = { body: { ...ack, status: "hibernated" } };
	assert.equal(
		await m.admitChatDraft(key, sendInput("first ")),
		`cloud:${ack.session_id}`,
	);
	assert.equal(
		store.getState().sessionsById[`cloud:${ack.session_id}`].updated_at,
		1_790_000_000,
	);
	assert.deepEqual(calls[2], calls[3]);
	assert.equal(calls.length, 4);
});

// A real account query announces settlement before QueryClient commits its
// answer. Neither that gap nor the initial disabled catalogue means sign-out.
async function mountColdProfile(t, id) {
	const { createElement: h } = await import("react");
	const { createRoot } = await import("react-dom/client");
	const { flushSync } = await import("react-dom");
	const { QueryClient, QueryClientProvider } = await import(
		"@tanstack/react-query"
	);
	const client = new QueryClient({
		defaultOptions: { queries: { gcTime: 0 } },
	});
	const root = createRoot(document.createElement("div"));
	const profile = Promise.withResolvers();
	const request = window.api.desktop.request;
	let reading = false;
	window.api.desktop.request = async (req) => {
		if (req.op === "capabilities")
			return {
				status: 200,
				body: { result: { desktop_available: true, features: { radient: 1 } } },
			};
		if (req.op !== "radient.request") return request(req);
		assert.equal(req.control.operation, "account");
		reading = true;
		await profile.promise;
		return {
			status: 200,
			body: { data: { result: { account: { id, status: "active" } } } },
		};
	};
	t.after(() => {
		root.unmount();
		client.clear();
		profile.resolve();
		window.api.desktop.request = request;
	});
	function Sync() {
		m.useRadientUserQuery();
		m.useCloudCatalogueSync();
		return null;
	}
	flushSync(() => root.render(h(QueryClientProvider, { client }, h(Sync))));
	await eventually(() => reading);
	return { client, profile };
}

for (const event of ["sign-out", "profile absence"])
	test(`cold pending to settled ${event} retires a saved press without a recovery draft`, async (t) => {
		const store = m.useCanonicalSessionsStore;
		const saved = store.getState();
		const key = "lop.cloudPromptSeconds.v1";
		const sid = "cloud:cold";
		const born = 1_700_000_000;
		store.setState(store.getInitialState(), true);
		m.resetCloudAccess("fixture", true, "a");
		const raw = { session_id: "cold", created_at: born, status: "running" };
		store.getState().settleCloudCatalogue([m.normalizeCloudSession(raw)]);
		currentHandler = async () => ({ status: 202, body: { accepted: true } });
		assert.equal(
			await m.admitChatDraft(`send:${sid}`, sendInput("test"), sid),
			sid,
		);
		const { merge, partialize } = store.persist.getOptions();
		store.setState(
			merge(partialize(store.getState()), store.getInitialState()),
			true,
		);
		assert.equal(store.getState().cloudDraftRecovery, undefined);
		const { client } = await mountColdProfile(t, "a");
		t.after(() => {
			store.setState(saved);
			localStorage.removeItem(key);
		});
		assert.ok(localStorage.getItem(key));
		assert.equal(store.getState().cloudCatalogueEnabled, false);
		if (event === "sign-out") m.beginRadientAuthoritySignOut(client);
		else {
			m.settleRadientAuthority(client, m.radientAuthorityEpoch(client));
			client.setQueryData(m.radientUserKeys.user(), null);
		}
		assert.equal(localStorage.getItem(key), null);
		m.resetCloudAccess("new", true, "a");
		store.getState().settleCloudCatalogue([m.normalizeCloudSession(raw)]);
		assert.equal(store.getState().sessionsById[sid].updated_at, born);
	});

for (const owner of ["same", "different", "signed out", "started writing"]) {
	test(`paid restart: verified ${owner} account`, async (t) => {
		const { key, store, selection, calls, replies, paid } = paidFixture(t);
		const text = "  my unsent writing  ";
		const inputs = m.useConversationInputStore;
		const original = inputs.getState();
		t.after(() => inputs.setState(original));
		const ordinary = `draft:${crypto.randomUUID()}`;
		original.setCurrentInput(key, text);
		await m.reservePreparation(await m.quotePreparation(key));
		replies["/send"] = { status: 502 };
		assert.equal(await m.admitChatDraft(key, sendInput(text)), null);
		seedCloudDraft(ordinary);
		original.setCurrentInput(ordinary, "private");
		const { partialize, merge } = store.persist.getOptions();
		const saved = JSON.parse(JSON.stringify(partialize(store.getState())));
		const marker = { phase: "lost", accountId: selection.account_id };
		assert.deepEqual(saved.drafts[key].cloudPreparation, marker);
		const { partialize: saveInput, merge: mergeInput } =
			inputs.persist.getOptions();
		inputs.setState(
			mergeInput(
				JSON.parse(JSON.stringify(saveInput(inputs.getState()))),
				inputs.getInitialState(),
			),
		);
		store.setState(merge(saved, store.getInitialState()), true);
		const landing = store.getState().activeDraftKey;
		assert.notEqual(landing, key);
		assert.equal(paid(), undefined);
		assert.deepEqual(
			partialize(store.getState()).drafts[key].cloudPreparation,
			marker,
		);
		if (owner === "started writing")
			inputs.getState().setCurrentInput(landing, "new writing");
		const input = () =>
			inputs.getState().inputByConversation[key]?.currentInput;
		// No preloaded identity: fence the catalogue, leave the editor unreachable,
		// and keep the inert marker through further persistence while we wait.
		const id = owner === "different" ? "another" : selection.account_id;
		const reads = [];
		currentHandler = async ({ method, url }) => {
			reads.push(method);
			return {
				body: url.endsWith("capacity")
					? { enabled: true, offered: true }
					: { sessions: [] },
			};
		};
		assert.ok(store.getState().drafts[ordinary]);
		const { client, profile } = await mountColdProfile(t, id);
		assert.equal(store.getState().cloudCatalogueEnabled, false);
		assert.equal(store.getState().drafts[ordinary], undefined);
		assert.equal(inputs.getState().inputByConversation[ordinary], undefined);
		assert.equal(paid(), undefined);
		store.getState().openDraft(key);
		assert.equal(store.getState().activeDraftKey, landing);
		assert.equal(await m.admitChatDraft(key, sendInput(text)), null);
		assert.equal(await m.quotePreparation(key), null);
		assert.deepEqual(
			partialize(store.getState()).drafts[key]?.cloudPreparation,
			marker,
		);
		assert.equal(input(), text);
		assert.deepEqual(reads, []);
		if (owner === "signed out") m.beginRadientAuthoritySignOut(client);
		profile.resolve();
		await eventually(
			() => client.getQueryData(m.radientUserKeys.user())?.account?.id === id,
		);
		if (owner !== "signed out") {
			await eventually(
				() => store.getState().cloudCatalogueDedicated && !client.isFetching(),
			);
			assert.deepEqual(reads, ["GET", "GET"]);
		} else assert.deepEqual(reads, []);
		assert.equal(store.getState().cloudDraftRecovery, undefined);
		if (owner === "same" || owner === "started writing") {
			assert.equal(
				store.getState().activeDraftKey,
				owner === "same" ? key : landing,
			);
			assert.deepEqual(paid(), marker);
			assert.equal(input(), text);
			assert.equal(await m.admitChatDraft(key, sendInput(text)), null);
			assert.equal(await m.quotePreparation(key), null);
			// A → B → A must not replay the cold recovery a second time.
			for (const account of ["another", id]) {
				m.beginRadientAuthorityTransition(client);
				m.settleRadientAuthority(
					client,
					m.radientAuthorityEpoch(client),
					account,
				);
				client.setQueryData(m.radientUserKeys.user(), {
					account: { id: account },
				});
				assert.equal(paid(), undefined);
			}
			// Drain the final owner's reads before the shared HTTP fixture changes.
			await eventually(
				() => store.getState().cloudCatalogueDedicated && !client.isFetching(),
			);
			assert.ok(reads.every((method) => method === "GET"));
		}
		assert.equal(paid(), undefined);
		assert.equal(input(), undefined);
		assert.equal(calls.length, 3);
	});
}

test("a write during the network walk outranks its older complete answer", async (t) => {
	const { store, client } = await mountCatalogue(t, () => ({
		body: { sessions: [{ session_id: "old", title: "before" }] },
	}));
	await eventually(() => store.getState().cloudSummaries["cloud:old"]);
	currentHandler = async () => {
		store.getState().settleCloudCatalogue([
			m.normalizeCloudSession({
				session_id: "old",
				title: "after",
				pinned: true,
			}),
			m.normalizeCloudSession({ session_id: "created" }),
		]);
		return { body: { sessions: [{ session_id: "old", title: "before" }] } };
	};
	await client.refetchQueries({ queryKey: m.cloudKeys.sessions });
	const rows = store.getState().cloudSummaries;
	assert.equal(rows["cloud:old"].title, "after");
	assert.ok(rows["cloud:old"].pinned && rows["cloud:created"]);
});

const quoted = m.normalizeCloudCapacity({
	funded: true,
	prices: { cheap: "0.04", fast: "0.19" },
});
function seedCloudDraft(key, extra = {}) {
	m.useCanonicalSessionsStore.setState((s) => ({
		cloudCreateCapacity: quoted,
		drafts: {
			...s.drafts,
			[key]: {
				key,
				text: "",
				createRequestId: globalThis.crypto.randomUUID(),
				admissionRequestId: globalThis.crypto.randomUUID(),
				computeTarget: { kind: "cloud", mode: "cheap" },
				pending: false,
				...extra,
			},
		},
		cloudRefusals: {},
	}));
}

function summaryWire(sessionId, status) {
	return {
		session_id: sessionId,
		status,
		compute_mode: "cheap",
		created_at: 1700000100,
		updated_at: 1700000100,
	};
}

const sendInput = (text) => ({
	text,
	attachments: [],
	images: [],
	mode: "prompt",
	cwd: "/workspace",
});

// ---------------------------------------------------------------- B1

test("B1: P4 `{messages:[{id,role,text,content}]}` history reduces to 2 canonical records and empty next_cursor stops paging", () => {
	const body = {
		messages: [
			{
				id: "m1",
				role: "user",
				text: "hello cloud",
				content: "hello cloud",
				created_at: 1700000001,
			},
			{
				id: "m2",
				role: "assistant",
				text: "hi back",
				content: "hi back",
				created_at: 1700000002,
			},
		],
		next_cursor: "",
		has_more: true,
	};
	const page = m.parseCloudHistoryPage(body);
	assert.equal(page.messages.length, 2);
	assert.equal(page.hasMore, false);
	assert.equal(page.nextCursor, null);

	const reduced = m.applyHistoryPage(
		m.EMPTY_TRANSCRIPT,
		{
			entries: page.entries,
			has_more: page.hasMore,
			cursor_missing: false,
		},
		{ replace: true, keepPaging: true },
	);
	assert.equal(reduced.records.length, 2);
	assert.ok(JSON.stringify(reduced.records).includes("hello cloud"));
	assert.ok(JSON.stringify(reduced.records).includes("hi back"));

	const state = m.applyCloudHistoryPageToState(
		m.createCloudTranscriptState(),
		body,
	);
	assert.equal(state.transcript.records.length, 2);
	assert.equal(state.hasMore, false);

	// Canonical `{type:"message", payload:{role, content:[...]}}` entries also adapt.
	const canon = m.parseCloudHistoryPage({
		entries: [
			{
				id: "e1",
				ts: 1700000005,
				type: "message",
				payload: {
					role: "user",
					content: [{ type: "text", text: "canonical entry text" }],
				},
			},
		],
		next_cursor: null,
	});
	assert.equal(canon.messages.length, 1);
	assert.equal(canon.messages[0].text, "canonical entry text");
});

test("B1: literal §3.2 P3 SSE byte stream (split chunks, missing event:, heartbeat) renders STREAMED_LIVE_TOKEN with version dedupe", () => {
	const rawStream = [
		'event: snapshot\ndata: {"type":"snapshot","epoch":"e1","version":1,"session":{"session_id":"c_test","status":"running"},"messages_tail":[],"pending_queue":[]}\n\n',
		": heartbeat\n\n",
		'event: session_status\ndata: {"type":"session_status","epoch":"e1","version":2,"status":"running","turn_running":true}\n\n',
		'data: {"type":"projection","epoch":"e1","version":3,"session_id":"c_test","projection":{"kind":"session","session_id":"c_test","messages":[{"id":"m1","role":"assistant","text":"STREAMED_LIVE_TOKEN"}]}}\n\n',
	].join("");

	let state = m.createCloudTranscriptState();
	const decoder = new m.CloudSseByteDecoder();
	// Feed in awkward 11-byte chunks so CRLF/newline/JSON boundaries split mid-token.
	for (let i = 0; i < rawStream.length; i += 11) {
		for (const frame of decoder.push(rawStream.slice(i, i + 11))) {
			state = m.applyCloudSseFrameToState(state, frame).state;
		}
	}
	assert.equal(state.turnRunning, true);
	assert.ok(
		JSON.stringify(state.transcript.records).includes("STREAMED_LIVE_TOKEN"),
		"streamed token reached canonical transcript records",
	);

	// Continuation projection (version 4, carries `event:` name) updates message.
	const next = m.applyCloudSseFrameToState(state, {
		event: "projection",
		data: '{"type":"projection","epoch":"e1","version":4,"session_id":"c_test","projection":{"kind":"session","session_id":"c_test","messages":[{"id":"m1","role":"assistant","text":"STREAMED_LIVE_TOKEN tail"}]}}',
	});
	state = next.state;
	assert.ok(
		JSON.stringify(state.transcript.records).includes(
			"STREAMED_LIVE_TOKEN tail",
		),
	);

	// Replay of version 4 is stale: ignored, never double-applied.
	const replay = m.applyCloudSseFrameToState(state, {
		event: "projection",
		data: '{"type":"projection","epoch":"e1","version":4,"messages":[{"id":"m1","role":"assistant","text":"DUPLICATE_TEXT"}]}',
	});
	assert.equal(replay.action, "ignored");

	// message_delta with NO `event:` field still applies (§3.2 rule 1 + 4).
	const delta = m.applyCloudSseFrameToState(state, {
		data: '{"type":"message_delta","epoch":"e1","version":5,"message_id":"m1","delta":"!"}',
	});
	assert.equal(delta.action, "applied");
	assert.ok(
		JSON.stringify(delta.state.transcript.records).includes(
			"STREAMED_LIVE_TOKEN tail!",
		),
	);

	// Version gap on self-contained projection applies projection and flags gap-resync.
	const gap = m.applyCloudSseFrameToState(delta.state, {
		event: "projection",
		data: '{"type":"projection","epoch":"e1","version":9,"projection":{"kind":"session","messages":[{"id":"m1","role":"assistant","text":"STREAMED_LIVE_TOKEN tail! after-gap"}]}}',
	});
	assert.equal(gap.action, "gap-resync");
	assert.ok(JSON.stringify(gap.state.transcript.records).includes("after-gap"));

	// Mismatched epoch on non-snapshot is stale (ignored).
	const wrongEpoch = m.applyCloudSseFrameToState(gap.state, {
		data: '{"type":"projection","epoch":"other-epoch","version":10,"messages":[{"id":"m1","role":"assistant","text":"WRONG_EPOCH"}]}',
	});
	assert.equal(wrongEpoch.action, "ignored");
});

test("cloud settings are one typed owner-scoped runner command, with no local profile or credentials", () => {
	const sessionId = "cloud:cs_test";
	const path = "/v1/desktop/cloud-sessions/cs_test/settings";
	const requestId = crypto.randomUUID();
	const base = { op: "cloud_sessions.set_settings", sessionId, requestId };
	const endpoint = (input) =>
		m.desktopEndpoint(m.desktopRequestSchema.parse(input));
	assert.deepEqual(endpoint({ op: "cloud_sessions.settings", sessionId }), {
		path,
		method: "GET",
	});
	assert.deepEqual(
		endpoint({
			...base,
			provider: "radient",
			modelId: "vendor/leaf",
			effort: "medium",
		}),
		{
			path,
			method: "PATCH",
			body: {
				request_id: requestId,
				provider: "radient",
				model_id: "vendor/leaf",
				effort: "medium",
			},
		},
	);
	for (const command of [
		{ team: "analysis" },
		{ team: "" },
		{ effort: "high" },
	]) {
		assert.deepEqual(endpoint({ ...base, ...command }).body, {
			request_id: requestId,
			...command,
		});
	}
	assert.deepEqual(
		endpoint({ ...base, team: "selected", teamSource: "local" }).body,
		{
			request_id: requestId,
			team: "selected",
			team_source: "local",
		},
	);
	for (const malformed of [
		{},
		{ teamSource: "local" },
		{ team: "", teamSource: "local" },
		{ team: "   ", teamSource: "local" },
		{ team: "a", teamSource: "unknown" },
		{ effort: "high", teamSource: "local" },
		{ team: "a", effort: "high" },
		{ provider: "", modelId: "x" },
		{ modelId: "x" },
		{ team: "a", sessionId: "../host" },
		{ team: "a", apiKey: "sample" },
	]) {
		assert.equal(
			m.desktopRequestSchema.safeParse({ ...base, ...malformed }).success,
			false,
		);
	}
});

// Capture exactly what a newly bound pane can render on the FIRST store
// notification. Reading after admission alone would miss a blank frame
// between create and the pending user row moving off the draft.
async function admitWithOpeningEcho(key, text) {
	const store = m.useCanonicalSessionsStore;
	const requestId = store.getState().drafts[key].admissionRequestId;
	const rows = (identity) =>
		m
			.seedPendingSends(identity, m.EMPTY_TRANSCRIPT)
			.records.map(({ kind, id, text }) => ({ kind, id, text }));
	const expected = [{ kind: "user", id: requestId, text }];
	let firstBound;
	let boundId;
	const unsubscribe = store.subscribe((state) => {
		const id = state.drafts[key]?.sessionId;
		if (id && !boundId) {
			boundId = id;
			firstBound = rows(id);
		}
	});
	try {
		const admission = m.admitChatDraft(key, sendInput(text));
		const atPress = rows(key);
		const id = await admission;
		assert.deepEqual(atPress, expected, "visible while create is outstanding");
		assert.equal(boundId, id);
		assert.deepEqual(firstBound, expected, "first render under the cloud id");
		assert.deepEqual(rows(id), expected, "one prompt through startup");
		assert.deepEqual(rows(key), []);
		return id;
	} finally {
		unsubscribe();
		m.discardPendingSends(key);
		if (boundId) m.discardPendingSends(boundId);
	}
}

test("Cloud sidebar clocks require confirmation, survive legacy refresh and respect the original press", async (t) => {
	const store = m.useCanonicalSessionsStore;
	const original = store.getState();
	const id = "cloud:clock";
	t.after(() => {
		m.discardPendingSends(id);
		store.setState(original);
	});
	const born = 1_700_000_000;
	let now = (born + 86400) * 1000;
	t.mock.method(Date, "now", () => now);
	const list = (extra = {}) =>
		store.getState().settleCloudCatalogue([
			m.normalizeCloudSession({
				session_id: "clock",
				status: "running",
				busy: false,
				created_at: born,
				last_activity_at: now,
				...extra,
			}),
		]);
	const row = () => store.getState().sessionsById[id];
	const send = (text) => m.admitChatDraft(`send:${id}`, sendInput(text), id);
	m.resetCloudAccess("epoch-a", true, "a");
	list();
	store.setState({ activeSessionId: id, activeDraftKey: null });
	const first = now / 1000;
	const attempts = [];
	let reply = { status: 502 };
	currentHandler = async (req) => {
		if (req.method === "POST") attempts.push(req.body.request_id);
		return reply;
	};
	assert.equal(await send("retry"), null);
	assert.equal(row().updated_at, born);
	now += 60000;
	reply = { status: 202, body: { accepted: true, command_id: "cmd" } };
	const retry = send("retry");
	assert.equal(
		row().updated_at,
		born,
		"optimistic sends are not clock evidence",
	);
	assert.equal(await retry, id);
	assert.equal(attempts.length, 2);
	assert.ok(attempts[0]);
	assert.equal(attempts[0], attempts[1]);
	assert.equal(row().updated_at, first);
	assert.equal(row().cloud_activity_fallback, false);
	list();
	assert.equal(row().updated_at, first);
	assert.equal(store.getState().activeSessionId, id);
	list({
		conversation_activity_at: new Date((first - 60) * 1000).toISOString(),
	});
	assert.equal(row().updated_at, first - 60);
	assert.equal(store.getState().cloudPrompts.get(id), undefined);
	const delayed = Promise.withResolvers();
	const dispatched = Promise.withResolvers();
	currentHandler = async () => {
		dispatched.resolve();
		return delayed.promise;
	};
	const later = send("new");
	await dispatched.promise;
	m.resetCloudAccess("epoch-a", false);
	assert.equal(row(), undefined);
	m.resetCloudAccess("epoch-b", true, "b");
	list();
	delayed.resolve(reply);
	assert.equal(await later, null);
	assert.equal(row().updated_at, born);
	assert.equal(row().cloud_activity_fallback, true);
});

test("a cold launch requires a verified account and live membership; correction, denial and removal retire the local press", async (t) => {
	const store = m.useCanonicalSessionsStore;
	const initial = store.getState();
	const account = "fixture-desktop-account";
	const sid = "fixture-clock-only";
	const id = `cloud:${sid}`;
	const key = "lop.cloudPromptSeconds.v1";
	localStorage.removeItem(key);
	t.after(() => {
		m.discardPendingSends(id);
		localStorage.removeItem(key);
		store.setState(initial);
	});
	const birth = 1_700_000_000;
	let press = 1_790_000_000_000;
	t.mock.method(Date, "now", () => press);
	const list = (patch = {}) =>
		store.getState().settleCloudCatalogue([
			m.normalizeCloudSession({
				session_id: sid,
				title: "secret title",
				created_at: birth,
				last_activity_at: press,
				...patch,
			}),
		]);
	const clock = () => store.getState().sessionsById[id]?.updated_at;
	const restart = (owner = account) => {
		const { merge, partialize } = store.persist.getOptions();
		const saved = JSON.parse(JSON.stringify(partialize(store.getState())));
		assert.ok(!saved.cloudPrompts && !saved.cloudSummaries);
		store.setState(merge(saved, store.getInitialState()), true);
		m.resetCloudAccess(null, false, null, { profilePending: true });
		assert.equal(clock(), undefined);
		m.resetCloudAccess("verified", true, owner);
		assert.equal(clock(), undefined);
		list();
	};
	restart();
	currentHandler = async () => ({ status: 202, body: { accepted: true } });
	const send = async () => {
		press += 60000;
		assert.equal(
			await m.admitChatDraft(`send:${id}`, sendInput("secret body"), id),
			id,
		);
		assert.equal(clock(), press / 1000);
		const saved = localStorage.getItem(key);
		assert.equal(JSON.parse(saved).entries.length, 1);
		for (const privateValue of [account, sid, "secret", "verified"])
			assert.ok(!saved.includes(privateValue));
	};
	await send();
	restart();
	assert.equal(clock(), press / 1000);
	list({
		conversation_activity_at: new Date((birth + 120) * 1000).toISOString(),
	});
	assert.equal(clock(), birth + 120);
	restart();
	assert.equal(
		clock(),
		birth,
		"an authoritative correction retired the local estimate",
	);
	await send();
	restart("different-account");
	assert.equal(clock(), birth);
	restart();
	assert.equal(
		clock(),
		birth,
		"changing accounts across cold launches revoked local proof",
	);
	m.resetCloudAccess("verified-again", true, account);
	list();
	assert.equal(clock(), birth);
	await send();
	store.getState().settleCloudCatalogue([], { complete: true });
	assert.equal(clock(), undefined);
	restart();
	assert.equal(clock(), birth);
	await send();
	currentHandler = async (req) =>
		req.method === "DELETE"
			? { status: 200, body: { ok: true } }
			: {
					body: {
						sessions: [
							{
								id,
								locality: "cloud",
								name: "Relisted",
								status: "deleting",
								created_at: birth,
								mtime: press,
							},
						],
					},
				};
	assert.ok((await store.getState().deleteSession(id)).ok);
	assert.equal(store.getState().cloudSummaries[id], undefined);
	assert.equal(localStorage.getItem(key), null);
	await store.getState().fetchSessions();
	assert.notEqual(clock(), press / 1000);
	currentHandler = async () => ({ status: 202, body: { accepted: true } });
	restart();
	await send();
	m.resetCloudAccess("verified", false);
	assert.equal(localStorage.getItem(key), null);
	restart();
	assert.equal(clock(), birth);
});

test("a real terminal steer refusal offers the live tier, never the opposite default", async (t) => {
	const store = m.useCanonicalSessionsStore;
	const original = store.getState();
	t.after(() => store.setState(original));
	for (const [mode, preference, label] of [
		["cheap", "fast", "Cheaper"],
		["fast", "cheap", "Faster"],
	]) {
		const bare = `terminal_${mode}`;
		const id = `cloud:${bare}`;
		const writes = [];
		store.setState({ preferredCloudMode: preference });
		store.getState().settleCloudCatalogue([
			m.normalizeCloudSession({
				...summaryWire(bare, "running"),
				compute_mode: mode,
			}),
		]);
		currentHandler = async (req) => {
			if (req.method === "POST") writes.push(req.url);
			return { status: 409, body: { error: { code: "session_terminal" } } };
		};
		await m.admitChatDraft(`send:${id}`, sendInput("Terminal fixture"), id);
		const view = store.getState().cloudRefusals[m.cloudRefusalKey(id)];
		assert.deepEqual(
			view.actions.map((a) => [a.id, a.label]),
			[["new-chat", `Start new chat with ${label}`]],
		);
		assert.deepEqual(writes, [`/v1/desktop/cloud-sessions/${bare}/steer`]);
		assert.equal(store.getState().preferredCloudMode, preference);
		m.discardPendingSends(id);
	}
});

test("missing, pending or refused Fast quotes block a paid create without a delayed replay", async (t) => {
	const store = m.useCanonicalSessionsStore;
	const initial = store.getState();
	t.after(() => store.setState(initial));
	const requests = [];
	currentHandler = async ({ method, url }) => {
		requests.push([method, url]);
		return { status: 503 };
	};
	for (const [i, capacity] of [
		null,
		m.normalizeCloudCapacity({}),
		m.normalizeCloudCapacity({ prices: { cheap: "0.04" } }),
		m.normalizeCloudCapacity({
			compute_modes: [
				{ id: "fast", price_usd_per_hour: null, display_price: null },
			],
		}),
	].entries()) {
		const key = `draft:quote-${i}`;
		seedCloudDraft(key, { computeTarget: { kind: "cloud", mode: "fast" } });
		store.setState({ cloudCreateCapacity: capacity });
		assert.equal(
			await m.admitChatDraft(key, sendInput("Test blocked create")),
			null,
		);
		assert.equal(store.getState().drafts[key].computeTarget.mode, "fast");
		assert.equal(store.getState().drafts[key].submittedText, undefined);
		assert.equal(store.getState().drafts[key].pending, false);
		assert.equal(m.pendingSendForView(key), null);
		store.setState({ cloudCreateCapacity: quoted });
		assert.deepEqual(requests, []);
	}
});

test("capacity refresh immediately revokes the old quote until a successful account-scoped result", async (t) => {
	const { client, store, signIn } = await mountCatalogue(t, () => ({
		body: { sessions: [] },
	}));
	await eventually(() => store.getState().cloudCreateCapacity);
	const release = Promise.withResolvers();
	t.after(() => release.resolve());
	currentHandler = async () => {
		await release.promise;
		return { status: 503, body: { error: { code: "unavailable" } } };
	};
	const refresh = client.refetchQueries({ queryKey: m.cloudKeys.capacity });
	assert.equal(store.getState().cloudCreateCapacity, null);
	release.resolve();
	await refresh;
	assert.equal(store.getState().cloudCreateCapacity, null);
	currentHandler = async () => ({ body: { prices: { fast: "0.19" } } });
	await client.refetchQueries({ queryKey: m.cloudKeys.capacity });
	await eventually(
		() =>
			store.getState().cloudCreateCapacity?.modes.fast?.priceUsdPerHour ===
			"0.19",
	);
	signIn("b");
	assert.equal(store.getState().cloudCreateCapacity, null);
});

test("first use sends Fast explicitly and does not switch tiers or retry a billing refusal", async (t) => {
	const key = "draft:first-cloud-choice";
	const store = m.useCanonicalSessionsStore;
	const initial = store.getState();
	t.after(() => store.setState(initial));
	m.resetCloudAccess("test:first", true, "test:first");
	seedCloudDraft(key, { computeTarget: null });
	const state = store.getState();
	assert.equal(state.preferredCloudMode, "fast");
	state.setDraftComputeTarget(key, {
		kind: "cloud",
		mode: state.preferredCloudMode,
	});
	const writes = [];
	currentHandler = async (req) => {
		if (req.method === "POST") writes.push([req.url, req.body.compute_mode]);
		return { status: 402, body: { code: "insufficient_credits" } };
	};
	assert.equal(await m.admitChatDraft(key, sendInput("Review test")), null);
	assert.deepEqual(writes, [["/v1/desktop/cloud-sessions", "fast"]]);
	assert.equal(store.getState().drafts[key].computeTarget.mode, "fast");
});

test("a new text-only cloud turn is named and queued once, in the create request", async () => {
	const key = "draft:create-with-prompt";
	seedCloudDraft(key);
	const draft = m.useCanonicalSessionsStore.getState().drafts[key];
	const writes = [];
	currentHandler = async (req) => {
		if (req.method === "POST") {
			writes.push(req);
			return {
				status: 202,
				body: {
					session_id: "cs_first",
					status: "provisioning",
					compute_mode: "cheap",
				},
			};
		}
		return { status: 200, body: { sessions: [], has_more: false } };
	};
	const prompt = "Review   the\nstartup trace";
	assert.equal(await admitWithOpeningEcho(key, prompt), "cloud:cs_first");
	assert.equal(
		writes.length,
		1,
		"avoid a second round trip and duplicate steer",
	);
	assert.equal(writes[0].url, "/v1/desktop/cloud-sessions");
	assert.equal(writes[0].body.prompt, prompt);
	assert.equal(writes[0].body.compute_mode, draft.computeTarget.mode);
	assert.equal(writes[0].body.client_request_id, draft.admissionRequestId);
	assert.equal(writes[0].body.idempotency_key, draft.createRequestId);
	assert.equal(
		m.useCanonicalSessionsStore.getState().cloudSummaries["cloud:cs_first"]
			.title,
		"Review the startup trace",
	);
});

// ---------------------------------------------------------------- B2 + B3

test("B2/B3: bare _ok create binds session, waits for running, uploads all files BEFORE single steer", async () => {
	const key = "draft:b2b3-happy";
	seedCloudDraft(key);
	m.clearQueuedCloudUploads(key);
	const initialAdmissionId =
		m.useCanonicalSessionsStore.getState().drafts[key].admissionRequestId;
	m.stageCloudUploadFiles(key, [
		new File(["aaa"], "a.txt", { type: "text/plain" }),
		new File(["bbb"], "b.txt", { type: "text/plain" }),
	]);

	const ops = [];
	let getCount = 0;
	let runningBeforeFirstUpload = false;
	let uploadsBeforeSteer = 0;

	currentHandler = async (req) => {
		if (req.method === "POST" && req.url === "/v1/desktop/cloud-sessions") {
			ops.push("create");
			assert.equal(
				req.body.prompt,
				undefined,
				"files must arrive before the prompt",
			);
			// Bare `_ok` dict — NO `{result: ...}` wrapper.
			return {
				status: 200,
				body: {
					...summaryWire("cs_b2happy", "provisioning"),
					compute_mode: req.body.compute_mode,
				},
			};
		}
		if (
			req.method === "GET" &&
			req.url === "/v1/desktop/cloud-sessions/cs_b2happy"
		) {
			ops.push("get");
			getCount += 1;
			return {
				status: 200,
				body: summaryWire(
					"cs_b2happy",
					getCount >= 2 ? "running" : "provisioning",
				),
			};
		}
		if (
			req.method === "POST" &&
			req.url === "/v1/desktop/cloud-sessions/cs_b2happy/files/upload"
		) {
			ops.push("upload");
			if (req.body.path === "uploads/a.txt" && getCount >= 2) {
				runningBeforeFirstUpload = true;
			}
			if (uploadsBeforeSteer >= 0) uploadsBeforeSteer += 1;
			return {
				status: 200,
				body: { ok: true, path: req.body.path, size: 3 },
			};
		}
		if (
			req.method === "POST" &&
			req.url === "/v1/desktop/cloud-sessions/cs_b2happy/steer"
		) {
			ops.push("steer");
			assert.equal(uploadsBeforeSteer, 2, "both uploads finished before steer");
			assert.equal(req.body.text, "Hello cloud with files");
			assert.equal(req.body.request_id, initialAdmissionId);
			uploadsBeforeSteer = -999; // freeze counter
			return {
				status: 200,
				body: {
					accepted: true,
					queued: true,
					status: "running",
					command_id: "cmd1",
				},
			};
		}
		// Background catalogue list (`fetchSessions`) — benign empty page.
		return { status: 200, body: { sessions: [], has_more: false } };
	};

	const result = await admitWithOpeningEcho(key, "Hello cloud with files");
	assert.equal(result, "cloud:cs_b2happy");
	assert.equal(ops[0], "create");
	assert.equal(ops.filter((o) => o === "steer").length, 1);
	assert.equal(ops.filter((o) => o === "create").length, 1);
	assert.equal(ops.filter((o) => o === "upload").length, 2);
	assert.equal(
		runningBeforeFirstUpload,
		true,
		"uploaded only after VM running",
	);
	assert.ok(ops.indexOf("steer") > ops.lastIndexOf("upload"));
	assert.equal(m.cloudUploadItems(key).length, 0);
});

test("B3: failed upload strands nothing, keeps draft bound, sends NO steer, and retries uploads + steer without re-creating VM", async (t) => {
	const key = "draft:b3-retry";
	const session = "cloud:cs_b3retry";
	const rows = () =>
		m
			.seedPendingSends(session, m.EMPTY_TRANSCRIPT)
			.records.map((row) => row.text);
	t.after(() => m.discardPendingSends(session));
	seedCloudDraft(key);
	m.clearQueuedCloudUploads(key);
	m.stageCloudUploadFiles(key, [
		new File(["111"], "first.txt"),
		new File(["222"], "second.txt"),
	]);

	let createCalls = 0;
	let steerCalls = 0;
	let failUpload = true;
	const steerBodies = [];
	const firstUploadRows = [];

	currentHandler = async (req) => {
		if (req.method === "POST" && req.url === "/v1/desktop/cloud-sessions") {
			createCalls += 1;
			return {
				status: 200,
				body: summaryWire("cs_b3retry", "running"),
			};
		}
		if (
			req.method === "GET" &&
			req.url === "/v1/desktop/cloud-sessions/cs_b3retry"
		) {
			return { status: 200, body: summaryWire("cs_b3retry", "running") };
		}
		if (
			req.method === "POST" &&
			req.url === "/v1/desktop/cloud-sessions/cs_b3retry/files/upload"
		) {
			if (failUpload) firstUploadRows.push(rows());
			if (req.body.path === "uploads/second.txt" && failUpload) {
				return {
					status: 503,
					body: {
						error: {
							code: "admission_unavailable",
							message: "LEAKY_BACKEND_UPLOAD_SECRET",
							retry_after: 2,
						},
					},
				};
			}
			return {
				status: 200,
				body: { ok: true, path: req.body.path, size: 3 },
			};
		}
		if (
			req.method === "POST" &&
			req.url === "/v1/desktop/cloud-sessions/cs_b3retry/steer"
		) {
			steerCalls += 1;
			steerBodies.push(req.body);
			return {
				status: 200,
				body: { accepted: true, status: "running", command_id: "cmd_retry" },
			};
		}
		return { status: 200, body: { sessions: [], has_more: false } };
	};

	const r1 = await m.admitChatDraft(key, sendInput("Retry upload prompt"));
	assert.equal(r1, null);
	assert.deepEqual(firstUploadRows, [
		["Retry upload prompt"],
		["Retry upload prompt"],
	]);
	assert.deepEqual(
		rows(),
		["Retry upload prompt"],
		"the retry row stays mounted",
	);
	assert.equal(
		m.pendingSendForView(session),
		null,
		"a failed upload leaves no phantom send",
	);
	assert.equal(createCalls, 1);
	assert.equal(steerCalls, 0, "no prompt steer while an upload failed");
	assert.equal(
		m.useCanonicalSessionsStore.getState().drafts[key]?.sessionId,
		"cloud:cs_b3retry",
		"created session id stays bound on draft after upload failure",
	);
	const storeAfterFail = m.useCanonicalSessionsStore.getState();
	// A reload restores the user's text and recovery controls, not a new wait.
	m.discardPendingSends(session);
	assert.equal(
		m.resynthesisePendingSend(key, storeAfterFail.drafts[key]),
		true,
	);
	assert.deepEqual(rows(), ["Retry upload prompt"]);
	assert.equal(m.pendingSendForView(session), null);
	assert.equal(storeAfterFail.drafts[key].submittedText, "Retry upload prompt");
	const serializedRefusals = JSON.stringify(storeAfterFail.cloudRefusals);
	assert.ok(!serializedRefusals.includes("LEAKY_BACKEND_UPLOAD_SECRET"));
	const itemsAfterFail = m.cloudUploadItems(key);
	assert.ok(
		itemsAfterFail.length >= 1,
		"unuploaded file stays in visible queue",
	);

	// Retry from retained draft: reuses bound sessionId (zero new create) and steers once.
	failUpload = false;
	const r2 = await m.admitChatDraft(key, sendInput("Retry upload prompt"));
	assert.equal(r2, "cloud:cs_b3retry");
	assert.equal(m.pendingSendForView(session)?.text, "Retry upload prompt");
	assert.deepEqual(
		rows(),
		["Retry upload prompt"],
		"retry restores only one prompt",
	);
	assert.equal(createCalls, 1, "retry must NOT create a second VM");
	assert.equal(steerCalls, 1, "steer runs once after retry drain succeeds");
	assert.equal(steerBodies.length, 1);
	assert.equal(m.cloudUploadItems(key).length, 0);
});

test("B2: non-2xx `{error:{...}}` refusals keep code, limit and retry_after through store create catch", async () => {
	const key = "draft-b2-refusal";
	seedCloudDraft(key);
	m.clearQueuedCloudUploads(key);

	const direct = m.CloudRefusal.fromResponse(503, {
		error: {
			code: "capacity_unavailable",
			message: "LEAK_ME",
			retry_after: 12,
			limit: 5,
		},
	});
	assert.equal(direct.code, "capacity_unavailable");
	assert.equal(direct.retryAfterMs, 12000);
	assert.equal(direct.limit, 5);

	currentHandler = async (req) => {
		if (req.method === "POST" && req.url === "/v1/desktop/cloud-sessions") {
			return {
				status: 409,
				body: {
					error: {
						code: "run_limit",
						limit: 3,
						retry_after: 7,
						message: "RAW_SERVER_LIMIT_SENTENCE_LEAK",
					},
				},
			};
		}
		return { status: 200, body: { sessions: [], has_more: false } };
	};
	const r = await m.admitChatDraft(key, sendInput("Limit test"));
	assert.equal(r, null);
	const st = m.useCanonicalSessionsStore.getState();
	assert.ok(
		!JSON.stringify(st.cloudRefusals).includes(
			"RAW_SERVER_LIMIT_SENTENCE_LEAK",
		),
		"server message never leaks into refusal banner",
	);
	const views = Object.values(st.cloudRefusals);
	assert.equal(views.length, 1);
	assert.ok(views[0].body.includes("3"), "run_limit limit rendered into copy");
});

// ---------------------------------------------------------------- C1–C5

test("C1: only exact `insufficient_credits` claims nothing started; unmapped 402 falls back to generic + try-again", () => {
	const unmapped = m.cloudRefusalView(
		{ status: 402, code: "weird_payment_code" },
		{ phase: "create" },
	);
	assert.ok(!unmapped.body.includes("Nothing was started or charged"));
	assert.deepEqual(
		unmapped.actions.map((a) => a.id),
		["try-again"],
	);
	assert.equal(
		unmapped.actions.some((a) => a.id === "add-credits"),
		false,
	);

	const credits = m.cloudRefusalView(
		{ status: 402, code: "insufficient_credits" },
		{ phase: "create" },
	);
	assert.ok(credits.body.includes("Nothing was started or charged"));
	assert.deepEqual(
		credits.actions.map((a) => a.id),
		["add-credits"],
	);

	const billingExhausted = m.cloudRefusalView(
		{ status: 402, code: "billing_exhausted_running" },
		{ phase: "steer" },
	);
	assert.ok(!billingExhausted.body.includes("Nothing was started or charged"));
	assert.ok(billingExhausted.body.includes("put to sleep"));

	const inactive = m.cloudRefusalView(
		{ status: 402, code: "billing_inactive" },
		{ phase: "create" },
	);
	assert.deepEqual(
		inactive.actions.map((a) => a.id),
		["open-billing"],
	);
});

test("C2: `invalid_compute_mode` and `invalid_size` map to `refusal.budget_scope` with no retry CTA", () => {
	const expected =
		"This app could not send a valid start request. Update Local Operator to the latest version, then try again.";
	for (const code of ["invalid_compute_mode", "invalid_size"]) {
		const view = m.cloudRefusalView({ status: 400, code }, { phase: "create" });
		assert.equal(view.body, expected);
		assert.equal(view.slug, "budget-scope");
		assert.equal(view.actions.length, 0);
	}
});

test("C3: `session_deleting` is silent on every phase and paints zero store banner on real create refusal", async () => {
	for (const phase of [
		"create",
		"steer",
		"delete",
		"stop",
		"patch",
		"wake",
		"upload",
	]) {
		const view = m.cloudRefusalView(
			{ status: 409, code: "session_deleting" },
			{ phase },
		);
		assert.equal(view.silent, true, `phase ${phase} silent`);
		assert.equal(view.body, "");
		assert.equal(view.actions.length, 0);
	}
	// HTTP 200 `{silent:true, code:"session_deleting"}` shape from P4 also resolves silent.
	const http200Silent = m.cloudRefusalView(
		{ status: 200, body: { silent: true, code: "session_deleting" } },
		{ phase: "stop" },
	);
	assert.equal(http200Silent.silent, true);
	assert.equal(http200Silent.body, "");

	// Real `admitChatDraft` create returning 409 session_deleting writes no refusal banner.
	const key = "draft-c3-deleting";
	seedCloudDraft(key);
	m.clearQueuedCloudUploads(key);
	currentHandler = async (req) => {
		if (req.method === "POST" && req.url === "/v1/desktop/cloud-sessions") {
			return {
				status: 409,
				body: { error: { code: "session_deleting", silent: true } },
			};
		}
		return { status: 200, body: { sessions: [], has_more: false } };
	};
	const r = await m.admitChatDraft(key, sendInput("Never shown"));
	assert.equal(r, null);
	const st = m.useCanonicalSessionsStore.getState();
	assert.equal(Object.keys(st.cloudRefusals).length, 0);
	assert.equal(st.drafts[key]?.error, undefined);

	// Refusal card component and shelf stop handler guard silent views too.
	const cardSrc = readFileSync(
		"src/renderer/src/features/remote-compute/cloud-refusal-card.tsx",
		"utf8",
	);
	assert.ok(
		cardSrc.includes("if (view.silent || view.silentRefetch) return null;"),
	);
});

test("C4/C5: capacity_unavailable carries try-again (no unpriced switch-faster) and history_only wires start_from", () => {
	const cap = m.cloudRefusalView(
		{ status: 503, code: "capacity_unavailable", retry_after: 25 },
		{ phase: "wake" },
	);
	assert.equal(
		cap.body,
		"No cloud machines are free right now. Try again in a few minutes.",
	);
	assert.deepEqual(
		cap.actions.map((a) => a.id),
		["try-again"],
	);
	assert.equal(cap.retryAfterMs, 25000);

	const hist = m.cloudSessionBannerModel(
		{
			status: "hibernated",
			restoreState: "history_only",
			computeMode: "cheap",
			reasonCode: null,
		},
		{ lastSnapshotAt: "2026-12-27T10:00:00Z" },
	);
	assert.equal(hist.kind, "unsaved");
	assert.equal(hist.showStartFromSaved, true);
	assert.equal(
		hist.text,
		"Session stopped early. Chat history is saved; unsaved file changes were lost.",
	);

	// Fresh hibernation never claims lost files.
	const fresh = m.cloudSessionBannerModel(
		{
			status: "hibernated",
			restoreState: "fresh",
			computeMode: "cheap",
			reasonCode: null,
		},
		{ lastSnapshotAt: "2026-12-27T10:00:00Z" },
	);
	assert.equal(fresh.kind, "sleeping");

	// Restored snapshot never claims loss.
	const restored = m.cloudSessionBannerModel(
		{
			status: "failed",
			restoreState: "restored",
			computeMode: "cheap",
			reasonCode: null,
		},
		{ lastSnapshotAt: "2026-12-27T10:00:00Z" },
	);
	assert.equal(restored.kind, "resumed");

	const shelfSrc = readFileSync(
		"src/renderer/src/features/remote-compute/cloud-session-shelf.tsx",
		"utf8",
	);
	assert.ok(shelfSrc.includes("data-cloud-start-from"));
	assert.ok(shelfSrc.includes("ui.chat.cloud_session.spot.start_from"));
	// Duplicate workspace chip removed from shelf (single mount in composer).
	assert.ok(!shelfSrc.includes("<CloudWorkspaceMenu"));
});

test("C10: uploadFailureBody returns null on silent upload refusals and upload-scoped copy otherwise", () => {
	for (const err of [
		{
			status: 409,
			body: { error: { code: "session_deleting", silent: true } },
		},
		m.CloudRefusal.fromResponse(409, {
			error: { code: "session_deleting", silent: true },
		}),
		{ status: 409, body: { error: { code: "session_running", silent: true } } },
		m.CloudRefusal.fromResponse(409, { error: { code: "session_running" } }),
		new m.CloudRefusal({ status: 409, code: "custom_quiet", silent: true }),
	]) {
		assert.equal(
			m.uploadFailureBody(err),
			null,
			`silent refusal must not emit banner text: ${JSON.stringify(err)}`,
		);
	}

	assert.equal(
		m.uploadFailureBody({
			status: 500,
			body: { error: { code: "internal_error" } },
		}),
		"Upload failed",
	);
	assert.equal(
		m.uploadFailureBody({ status: 503, code: "capacity_unavailable" }),
		"Upload failed",
	);

	const creditsErr = {
		status: 402,
		body: { error: { code: "insufficient_credits" } },
	};
	const creditsMsg = m.uploadFailureBody(creditsErr);
	assert.equal(creditsMsg, m.cloudRefusalView(creditsErr).body);
	assert.notEqual(creditsMsg, "Upload failed");
	assert.ok(creditsMsg.includes("Add credits"));

	const menuSrc = readFileSync(
		"src/renderer/src/features/remote-compute/cloud-workspace-menu.tsx",
		"utf8",
	);
	assert.ok(menuSrc.includes("if (msg !== null) setUploadError(msg);"));
	assert.ok(!menuSrc.includes("ui.canvas.files.prepareError"));
});

test("D1: uploadItemStatusLabel maps queued/uploading/failed/intake without false failures", () => {
	assert.equal(
		m.uploadItemStatusLabel({ status: "queued", intake: false }),
		"Attached",
	);
	assert.equal(
		m.uploadItemStatusLabel({ status: "uploading", intake: false }),
		"Uploading file…",
	);
	assert.equal(
		m.uploadItemStatusLabel({ status: "failed", intake: false }),
		"Upload failed",
	);
	assert.equal(
		m.uploadItemStatusLabel({ status: "failed", intake: true }),
		"Not uploaded",
	);
	assert.equal(
		m.uploadItemStatusLabel({ status: "queued", intake: true }),
		"Not uploaded",
	);

	const menuSrc = readFileSync(
		"src/renderer/src/features/remote-compute/cloud-workspace-menu.tsx",
		"utf8",
	);
	assert.ok(menuSrc.includes("{uploadItemStatusLabel(item)}"));
	assert.ok(menuSrc.includes('item.status === "failed" && !item.intake'));
});

test("a retry reuses the prompt and both identities after a lost create response, without steering twice", async () => {
	const key = "draft-replay";
	seedCloudDraft(key, {
		model: {
			model_id: "vendor/leaf",
			provider: "radient",
			reasoning_effort: "medium",
		},
	});
	const bodies = [];
	currentHandler = async (req) => {
		if (req.method !== "POST") return { status: 200, body: { sessions: [] } };
		bodies.push(req.body);
		if (bodies.length === 1)
			return {
				status: 503,
				body: { error: { code: "admission_unavailable" } },
			};
		return {
			status: 202,
			body: { session_id: "cs_replay", status: "provisioning" },
		};
	};
	assert.equal(
		await m.admitChatDraft(key, sendInput("Test idempotency")),
		null,
	);
	assert.equal(
		await m.admitChatDraft(key, sendInput("Test idempotency")),
		"cloud:cs_replay",
	);
	assert.equal(bodies.length, 2);
	assert.deepEqual(bodies[0], bodies[1]);
	assert.equal(bodies[1].model, "vendor/leaf");
	assert.equal(bodies[1].effort, "medium");
});

for (const mismatch of [false, true])
	test(`upload readiness cannot replace a newer correction (wrong identity: ${mismatch})`, async (t) => {
		const store = m.useCanonicalSessionsStore;
		const saved = store.getState();
		const id = "cloud:files";
		const key = `send:${id}`;
		const at = 1_700_000_000;
		const raw = (time, sid = "files") => ({
			...summaryWire(sid, "running"),
			conversation_activity_at: new Date(time * 1000).toISOString(),
		});
		m.resetCloudAccess("files", true, "a");
		store.getState().settleCloudCatalogue([m.normalizeCloudSession(raw(at))]);
		m.stageCloudUploadFiles(key, [new File(["fixture"], "a.txt")]);
		const entered = Promise.withResolvers();
		const held = Promise.withResolvers();
		const request = window.api.desktop.request;
		const ops = [];
		t.after(() => {
			window.api.desktop.request = request;
			m.clearQueuedCloudUploads(key);
			m.discardPendingSends(id);
			store.setState(saved);
		});
		window.api.desktop.request = async (req) => {
			ops.push(req.op);
			if (req.op === "cloud_sessions.get") {
				entered.resolve();
				return held.promise;
			}
			return { status: 503, body: {} };
		};
		const pending = m.admitChatDraft(key, sendInput("files"), id);
		await entered.promise;
		store
			.getState()
			.settleCloudCatalogue([m.normalizeCloudSession(raw(at + 300))]);
		held.resolve({
			status: 200,
			body: raw(at + 10, mismatch ? "other" : "files"),
		});
		assert.equal(await pending, null);
		assert.deepEqual(
			ops,
			mismatch
				? ["cloud_sessions.get"]
				: ["cloud_sessions.get", "cloud_sessions.upload"],
		);
		assert.equal(store.getState().sessionsById[id].updated_at, at + 300);
		assert.equal(store.getState().sessionsById["cloud:other"], undefined);
	});

test("Stop during staged file preparation prevents late upload completion from steering", async () => {
	const key = "draft-with-files-stop";
	seedCloudDraft(key);
	m.stageCloudUploadFiles(key, [new File(["fixture"], "doc.txt")]);
	const posts = [];
	currentHandler = async (req) => {
		if (req.method === "POST") {
			posts.push(req.url);
			return { status: 202, body: summaryWire("cs_stop", "provisioning") };
		}
		if (req.url.endsWith("/cs_stop")) {
			m.cancelCloudUploadAdmission("cs_stop");
			return { status: 200, body: summaryWire("cs_stop", "running") };
		}
		return { status: 200, body: { sessions: [] } };
	};
	assert.equal(await m.admitChatDraft(key, sendInput("Read doc")), null);
	assert.deepEqual(posts, ["/v1/desktop/cloud-sessions"]);
	assert.equal(m.cloudUploadItems(key)[0].status, "queued");
	m.clearQueuedCloudUploads(key);
});
