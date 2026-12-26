import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import Module from "node:module";
import { dirname } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

// Real queries/decoders with synthetic IPC only: not a browser, runtime or hub.
const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
for (const key of [
	"window",
	"document",
	"localStorage",
	"HTMLElement",
	"Element",
	"Node",
	"MutationObserver",
	"navigator",
	"NodeFilter",
	"DocumentFragment",
	"CustomEvent",
	"HTMLInputElement",
	"HTMLButtonElement",
	"HTMLTextAreaElement",
])
	Object.defineProperty(globalThis, key, {
		configurable: true,
		value: dom.window[key],
	});
// No canvas in JSDOM: report unsupported emoji rather than logging its
// not-implemented diagnostic during the real list's capability warmup.
dom.window.HTMLCanvasElement.prototype.getContext = () => null;
globalThis.getComputedStyle = dom.window.getComputedStyle;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
const control = process.env.THREAD_WINDOW_OWNER_CONTROL_REF;
const oldOwnerSource = control
	? execFileSync(
			"git",
			[
				"show",
				`${control}:src/renderer/src/features/team-bridge/use-team-bridge-owner-audit.ts`,
			],
			{ encoding: "utf8" },
		)
	: null;
const OWNER_QUERY_MODULE = /\/use-team-bridge-owner-audit\.ts$/;
// Reuse the audit render suite's dependency boundary: the rail needs one
// sidebar token, not the chat application. The panel and list stay real.
const sidebarSource = readFileSync(
	"src/renderer/src/features/chat/components/chat-sidebar.tsx",
	"utf8",
);
const rowCurrentLiteral = sidebarSource.match(
	/export const rowCurrent =\s*("[^"]+")/,
)?.[1];
assert.ok(rowCurrentLiteral);
const CHAT_SIDEBAR_MODULE = /chat\/components\/chat-sidebar$/;
const ANY_STUB_MODULE = /.*/;
const viewPlugin = {
	name: "audit-view-test-boundary",
	setup(b) {
		b.onResolve({ filter: CHAT_SIDEBAR_MODULE }, () => ({
			path: "sidebar",
			namespace: "thread-test-stub",
		}));
		b.onLoad(
			{ filter: ANY_STUB_MODULE, namespace: "thread-test-stub" },
			() => ({
				contents: `export const rowCurrent = ${rowCurrentLiteral};`,
				loader: "js",
			}),
		);
	},
};
const bundle = await build({
	stdin: {
		contents: `
		export {OwnerAuditPanelView} from './src/renderer/src/features/team-bridge/team-bridge-owner-audit';
		export * from './src/renderer/src/features/team-bridge/use-thread-reply-window';
		export {useOwnerAuditReplies} from './src/renderer/src/features/team-bridge/use-team-bridge-owner-audit';
		export {loadThreadPage} from './src/renderer/src/features/team-bridge/team-bridge-thread-read';
        export {createOwnerAuditQueryFixture} from './src/renderer/src/features/team-bridge/team-bridge-owner-audit-query.fixture';
		export {TeamBridgeOwnerAuditApi} from './src/renderer/src/shared/api/local-operator/team-bridge-owner-audit-api';
		export {DesktopControlError} from './src/renderer/src/shared/api/local-operator/desktop-api';
		export {desktopRequestSchema,desktopEndpoint} from './src/shared/desktop-contract';
		export {QueryClient,QueryClientProvider} from '@tanstack/react-query';
		export {radientUserKeys} from './src/renderer/src/shared/hooks/radient-account-authority';
		export {teamBridgeKeys} from './src/renderer/src/features/team-bridge/team-bridge-keys';
	`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	write: false,
	format: "cjs",
	platform: "node",
	external: ["react", "react-dom"],
	tsconfig: "tsconfig.app.json",
	alias: { "@shared": `${process.cwd()}/src/renderer/src/shared` },
	jsx: "automatic",
	loader: { ".css": "empty" },
	plugins: [
		viewPlugin,
		...(oldOwnerSource
			? [
					{
						name: "baseline-owner-query",
						setup(b) {
							b.onLoad({ filter: OWNER_QUERY_MODULE }, (args) => ({
								contents: oldOwnerSource,
								loader: "ts",
								resolveDir: dirname(args.path),
							}));
						},
					},
				]
			: []),
	],
});
const mod = new Module(`${process.cwd()}/.thread-window-test.cjs`);
mod.filename = `${process.cwd()}/.thread-window-test.cjs`;
mod.paths = Module._nodeModulePaths(process.cwd());
mod._compile(bundle.outputFiles[0].text, mod.filename);
const m = mod.exports;
after(() => dom.window.close());
const OWNER = "acct_fixture";
const TENANT = "org_fixture";
const CID = "bcv_test0001";
const ROOT = "bcmsg_root0001";
const rootMessage = {
	id: ROOT,
	conversation_id: CID,
	seq: 1,
	sender: { account_id: OWNER, kind: "human", display_label: "Fixture" },
	body: "Synthetic root",
	origin: "human",
	created_at: "2026-11-01T00:00:00Z",
};
const row = (seq) => ({
	...rootMessage,
	id: `bcmsg_reply${String(seq).padStart(8, "0")}`,
	seq,
	thread_root_id: ROOT,
});
function page(start, count = 50, extra = {}) {
	return {
		root: rootMessage,
		replies: Array.from({ length: count }, (_, i) => row(start + i)),
		has_more: start > 2,
		next_before_seq: start > 2 ? start : undefined,
		order: "desc",
		...extra,
	};
}
function transport(handler) {
	const calls = [];
	window.api = {
		desktop: {
			request: async (input) => {
				calls.push(input);
				const result = await handler(input);
				return { status: 200, kind: "json", body: { status: 200, result } };
			},
		},
	};
	return calls;
}
async function mount(useHook) {
	const client = new m.QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
		},
	});
	client.setQueryData(m.radientUserKeys.user(), {
		account: { id: OWNER, email: "fixture@example.invalid" },
	});
	client.setQueryData(m.teamBridgeKeys.statusFor(OWNER), {
		account_id: OWNER,
		state: "ready",
		read_only: false,
		local: { enabled: true },
	});
	let current;
	function Probe() {
		current = useHook(client);
		return null;
	}
	const host = document.createElement("div");
	document.body.append(host);
	const reactRoot = createRoot(host);
	await act(async () =>
		reactRoot.render(
			React.createElement(
				m.QueryClientProvider,
				{ client },
				React.createElement(Probe),
			),
		),
	);
	let unmounted = false;
	const unmount = async () => {
		if (unmounted) return;
		await act(async () => reactRoot.unmount());
		unmounted = true;
		host.remove();
	};
	return {
		client,
		unmount,
		async rerender() {
			await act(async () =>
				reactRoot.render(
					React.createElement(
						m.QueryClientProvider,
						{ client },
						React.createElement(Probe),
					),
				),
			);
		},
		get query() {
			return current;
		},
		async close() {
			await unmount();
			client.clear();
		},
	};
}
async function until(check) {
	for (let i = 0; i < 80; i++) {
		if (check()) return;
		await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
	}
	assert.ok(check(), "query did not settle within the bounded wait");
}
const identity = { conversationId: CID, rootId: ROOT };
const key = ["team-bridge", "replies", OWNER, TENANT, CID, ROOT];
function generic(read, options = {}) {
	return () =>
		m.useThreadReplyWindow({ queryKey: key, identity, read, ...options });
}

test("both reply endpoints serialize DESC/before without default after, preserving legacy wire", () => {
	for (const op of [
		"team_bridge.messages.replies",
		"team_bridge.owner_audit.replies",
	]) {
		const base = {
			op,
			conversation_id: CID,
			message_id: ROOT,
			expected_account_id: OWNER,
			tenant_id: TENANT,
		};
		for (const options of [
			{ order: "desc", limit: 50 },
			{ order: "desc", before_seq: 9951, limit: 50 },
		]) {
			const endpoint = m.desktopEndpoint(
				m.desktopRequestSchema.parse({ ...base, ...options }),
			);
			const query = new URL(endpoint.path, "http://fixture.invalid")
				.searchParams;
			assert.equal(query.get("order"), "desc");
			assert.equal(query.has("after_seq"), false);
			assert.equal(
				query.get("before_seq"),
				options.before_seq === undefined ? null : "9951",
			);
		}
		const legacy = new URL(
			m.desktopEndpoint(m.desktopRequestSchema.parse(base)).path,
			"http://fixture.invalid",
		).searchParams;
		assert.equal(legacy.has("before_seq"), false);
		assert.equal(legacy.has("order"), false);
		assert.equal(legacy.has("after_seq"), false);
	}
});

test("actual owner reply hook opens bounded newest, not the legacy oldest window", async () => {
	const calls = transport((input) =>
		input.order === "desc"
			? page(9951)
			: page(2, 50, { order: undefined, has_more: true, next_after_seq: 52 }),
	);
	const h = await mount(() =>
		m.useOwnerAuditReplies({ accountId: OWNER, tenantId: TENANT }, CID, ROOT),
	);
	try {
		await until(() => h.query.isSuccess || h.query.isError);
		assert.equal(h.query.isSuccess, true, String(h.query.error));
		assert.equal(h.query.data.pages[0].replies[0].seq, 9951);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].order, "desc");
		assert.equal(calls[0].after_seq, undefined);
		assert.equal(h.query.data.pages[0].replies.length, 50);
	} finally {
		await h.close();
	}
});

test("actual member decoder and query reverse PAGE order only, with exclusive older cursor", async () => {
	const calls = transport((input) =>
		input.before_seq === undefined ? page(9951) : page(9901),
	);
	const h = await mount(
		generic((mode, cursor) =>
			m.loadThreadPage(
				{ tenantId: TENANT, ...identity },
				OWNER,
				mode === "desc" ? undefined : (cursor ?? 0),
				mode === "desc" ? { order: "desc", beforeSeq: cursor } : undefined,
			),
		),
	);
	try {
		await until(() => h.query.isSuccess);
		await act(async () => {
			await h.query.fetchNextPage();
		});
		await until(() => h.query.data.pages.length === 2);
		assert.deepEqual(
			h.query.replies.map((r) => r.seq),
			Array.from({ length: 100 }, (_, i) => 9901 + i),
		);
		assert.equal(calls[1].before_seq, 9951);
		assert.equal(calls[1].after_seq, undefined);
	} finally {
		await h.close();
	}
});

test("old hub missing echo is discarded, then legacy ASC uses a separate cache key", async () => {
	const calls = transport(() =>
		page(2, 50, {
			order: undefined,
			has_more: false,
			next_before_seq: undefined,
		}),
	);
	const h = await mount(() =>
		m.useOwnerAuditReplies({ accountId: OWNER, tenantId: TENANT }, CID, ROOT),
	);
	try {
		await until(() => h.query.isSuccess);
		assert.equal(h.query.mode, "legacy");
		assert.equal(h.query.latestPageAvailable, false);
		assert.equal(calls.length, 2);
		assert.equal(calls[0].order, "desc");
		assert.equal(calls[1].order, undefined);
		assert.equal(calls[1].after_seq, 0);
		assert.ok(
			h.client
				.getQueryCache()
				.findAll()
				.filter((q) => q.queryKey.at(-1) === "desc")
				.every((q) => q.state.data === undefined),
		);
	} finally {
		await h.close();
	}
});

test("only unsupported initial query can downgrade; auth/permanent errors never do", async () => {
	for (const status of [401, 403, 404, 409, 500]) {
		const modes = [];
		const h = await mount(
			generic(async (mode) => {
				modes.push(mode);
				throw new m.DesktopControlError(
					status,
					"Synthetic refusal",
					undefined,
					"invalid_request",
				);
			}),
		);
		try {
			await until(() => h.query.isError);
			assert.deepEqual(modes, ["desc"]);
		} finally {
			await h.close();
		}
	}
	const modes = [];
	const h = await mount(
		generic(async (mode) => {
			modes.push(mode);
			if (mode === "desc")
				throw new m.DesktopControlError(
					422,
					"Synthetic old runtime",
					undefined,
					"invalid_request",
				);
			return page(2, 0, { order: undefined, has_more: false });
		}),
	);
	try {
		await until(() => h.query.isSuccess);
		assert.deepEqual(modes, ["desc", "legacy"]);
		assert.equal(h.query.mode, "legacy");
	} finally {
		await h.close();
	}
});

test("explicit empty terminal echo works; malformed order/root/boundaries cannot masquerade", async () => {
	for (const mutate of [
		(p) => ({ ...p, order: "asc" }),
		(p) => ({ ...p, root: { ...p.root, id: "bcmsg_other" } }),
		(p) => ({ ...p, next_before_seq: 123 }),
		(p) => ({ ...p, replies: [...p.replies].reverse() }),
	]) {
		let calls = 0;
		const h = await mount(
			generic(async () => {
				calls++;
				return mutate(page(9951));
			}),
		);
		try {
			await until(() => h.query.isError);
			assert.equal(calls, 1);
			assert.equal(h.query.mode, "desc");
		} finally {
			await h.close();
		}
	}
	const h = await mount(generic(async () => page(2, 0, { has_more: false })));
	try {
		await until(() => h.query.isSuccess);
		assert.equal(h.query.replies.length, 0);
		assert.equal(h.query.hasNextPage, false);
		assert.equal(h.query.mode, "desc");
	} finally {
		await h.close();
	}
});

test("six-page bound refuses visible eviction, slides only offscreen and resets newest explicitly", async () => {
	let evict = false;
	let calls = 0;
	const h = await mount(
		generic(
			async (_mode, cursor) => {
				calls++;
				return page(cursor === undefined ? 9951 : cursor - 50);
			},
			{ canEvict: () => evict },
		),
	);
	try {
		await until(() => h.query.isSuccess);
		for (let i = 0; i < 5; i++)
			await act(async () => {
				await h.query.fetchNextPage();
			});
		await until(() => h.query.data.pages.length === 6);
		assert.equal(h.query.replies.length, 300);
		await act(async () => {
			await h.query.fetchNextPage();
		});
		assert.equal(h.query.data.pages[0].replies[0].seq, 9951);
		assert.equal(h.query.replies.length, 300);
		evict = true;
		await act(async () => {
			await h.query.fetchNextPage();
		});
		await until(() => h.query.data.pages[0].replies[0].seq === 9901);
		assert.equal(h.query.latestPageAvailable, false);
		await act(async () => {
			await h.query.resetLatest();
		});
		await until(() => h.query.data?.pages.length === 1);
		assert.equal(h.query.latestPageAvailable, true);
		assert.equal(h.query.replies.length, 50);
		assert.equal(calls, 9);
	} finally {
		await h.close();
	}
});

test("unmount cancels held result and leaves no private reply cache", async () => {
	let release;
	const held = new Promise((resolve) => {
		release = resolve;
	});
	const h = await mount(generic(async () => held));
	let privateSuccesses = 0;
	const unsubscribe = h.client.getQueryCache().subscribe((event) => {
		if (
			event.query.queryKey.includes("replies") &&
			event.query.state.data !== undefined
		)
			privateSuccesses++;
	});
	await h.unmount();
	release(page(9951));
	await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
	try {
		await until(
			() => h.client.getQueryCache().findAll({ queryKey: key }).length === 0,
		);
		assert.ok(
			h.client.getQueryData(m.radientUserKeys.user()),
			"metadata remains: client.clear cannot masquerade as private gcTime:0",
		);
		assert.equal(
			privateSuccesses,
			0,
			"late private result never enters even a short-lived cache",
		);
	} finally {
		unsubscribe();
		await h.close();
	}
});

test("actual owner org switch cancels the old response without downgrading or caching its oldest window", async () => {
	let tenant = TENANT;
	let release;
	const held = new Promise((resolve) => {
		release = resolve;
	});
	const calls = transport((input) =>
		input.tenant_id === TENANT ? held : page(9951),
	);
	const h = await mount(() =>
		m.useOwnerAuditReplies({ accountId: OWNER, tenantId: tenant }, CID, ROOT),
	);
	try {
		await until(() => calls.length === 1);
		tenant = "org_other";
		await h.rerender();
		await until(() => h.query.isSuccess);
		release(page(2, 50, { order: undefined, has_more: false }));
		await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
		assert.equal(h.query.mode, "desc");
		assert.equal(h.query.replies[0].seq, 9951);
		assert.equal(calls.length, 2);
		assert.ok(
			h.client
				.getQueryCache()
				.findAll()
				.filter(
					(q) => q.queryKey.includes(TENANT) && q.queryKey.includes("replies"),
				)
				.every((q) => q.state.data === undefined),
		);
	} finally {
		release(page(2, 0, { has_more: false }));
		await h.close();
	}
});

test("actual owner sign-out during a held read rejects the body instead of retrying or falling back", async () => {
	let release;
	const held = new Promise((resolve) => {
		release = resolve;
	});
	const calls = transport(() => held);
	const h = await mount(() =>
		m.useOwnerAuditReplies({ accountId: OWNER, tenantId: TENANT }, CID, ROOT),
	);
	try {
		await until(() => calls.length === 1);
		await act(async () =>
			h.client.setQueryData(m.radientUserKeys.user(), null),
		);
		release(page(9951));
		// Main's subscribed authority generation parks the new query on sign-out;
		// cancellation is not an error/retry and must never admit the held body.
		await until(() => h.query.auditAuthRequired && !h.query.isFetching);
		assert.equal(h.query.data, undefined);
		assert.equal(calls.length, 1);
		assert.equal(h.query.mode, "desc");
	} finally {
		release(page(2, 0, { has_more: false }));
		await h.close();
	}
});

test("owner window retains main's one-retry 5xx recovery without automatic focus/reconnect retries", async () => {
	let attempts = 0;
	const calls = transport(() => {
		if (++attempts === 1)
			throw new m.DesktopControlError(503, "Synthetic unavailable");
		return page(9951);
	});
	const h = await mount(() =>
		m.useOwnerAuditReplies({ accountId: OWNER, tenantId: TENANT }, CID, ROOT),
	);
	try {
		await until(() => h.query.isSuccess);
		assert.equal(calls.length, 2);
		const query = h.client
			.getQueryCache()
			.findAll()
			.find((q) => q.queryKey.includes("replies"));
		assert.equal(query.options.enabled, true);
		assert.equal(query.options.retryDelay, 250);
		assert.equal(
			query.options.retry(
				0,
				new m.DesktopControlError(503, "Synthetic unavailable"),
			),
			true,
		);
		assert.equal(
			query.options.retry(
				1,
				new m.DesktopControlError(503, "Synthetic unavailable"),
			),
			false,
		);
		assert.equal(
			query.options.retry(
				0,
				new m.DesktopControlError(403, "Synthetic refusal"),
			),
			false,
		);
		assert.equal(query.options.refetchOnWindowFocus, false);
		assert.equal(query.options.refetchOnReconnect, false);
		assert.equal(query.options.retryOnMount, false);
	} finally {
		await h.close();
	}
});

test("reused story transport admits both real decoders and models old-server/runtime negotiation honestly", async () => {
	const fixture = m.createOwnerAuditQueryFixture({
		accountId: OWNER,
		tenantIds: [TENANT],
		conversations: [],
		members: [],
		message: rootMessage,
		unavailableMessage: { ...rootMessage, body: null },
	});
	const prior = window.api;
	window.api = { desktop: { request: fixture.request } };
	const scope = { accountId: OWNER, tenantId: TENANT };
	try {
		const member = await m.loadThreadPage(
			{ tenantId: TENANT, ...identity },
			OWNER,
			undefined,
			{ order: "desc" },
		);
		const owner = await m.TeamBridgeOwnerAuditApi.replies(
			scope,
			CID,
			ROOT,
			undefined,
			{ order: "desc" },
		);
		assert.equal(member.order, "desc");
		assert.equal(owner.order, "desc");
		assert.equal(member.replies.length, 50);
		assert.equal(owner.replies.at(-1).seq, 20000);
		fixture.setThreadMode("old-server");
		const ignored = await m.TeamBridgeOwnerAuditApi.replies(
			scope,
			CID,
			ROOT,
			undefined,
			{ order: "desc" },
		);
		assert.equal(ignored.order, undefined);
		assert.throws(() => m.admitReplyWindow(ignored));
		const legacy = await m.TeamBridgeOwnerAuditApi.replies(scope, CID, ROOT, 0);
		assert.equal(legacy.replies[0].seq, 10000);
		assert.equal(legacy.next_after_seq, 10050);
		fixture.setThreadMode("old-runtime");
		await assert.rejects(
			m.TeamBridgeOwnerAuditApi.replies(scope, CID, ROOT, undefined, {
				order: "desc",
			}),
			(e) => e.status === 422 && e.code === "invalid_request",
		);
	} finally {
		fixture.dispose();
		window.api = prior;
	}
});

test("only transient older-page errors retain the admitted window; auth/epoch refusals do not", async () => {
	for (const [error, retain] of [
		[new m.DesktopControlError(503, "Synthetic unavailable"), true],
		[new m.DesktopControlError(null, "Synthetic transport"), true],
		[new m.DesktopControlError(403, "Synthetic denied"), false],
		[new Error("Synthetic authority changed"), false],
	]) {
		const h = await mount(
			generic(async (_mode, cursor) => {
				if (cursor !== undefined) throw error;
				return page(9951);
			}),
		);
		try {
			await until(() => h.query.isSuccess);
			await act(async () => {
				await h.query.fetchNextPage();
			});
			await until(() => h.query.isError);
			assert.equal(h.query.keepWindowOnError, retain);
			assert.equal(h.query.mode, "desc");
		} finally {
			await h.close();
		}
	}
});

test("a reused message ID with a different sequence cannot corrupt the bounded global chronology", async () => {
	let calls = 0;
	const h = await mount(
		generic(async (_mode, cursor) => {
			calls++;
			if (cursor === undefined) return page(9951);
			const older = page(9901);
			older.replies[0] = { ...older.replies[0], id: row(9951).id };
			return older;
		}),
	);
	try {
		await until(() => h.query.isSuccess);
		await act(async () => {
			await h.query.fetchNextPage();
		});
		await until(() => h.query.isError);
		assert.equal(h.query.data.pages.length, 1);
		assert.equal(calls, 2);
		assert.equal(h.query.mode, "desc");
	} finally {
		await h.close();
	}
});

// Independent review6554794746 reproduced both failures on b418. Keep the
// non-evicting operations separate: post-send invalidation and polling must
// refresh the same six-page cache even while its newest page is visible.
for (const operation of ["refetch", "post-send invalidation", "poll"]) {
	test(`six-page ${operation} admits arrivals without evicting the visible newest page`, async (t) => {
		if (operation === "poll") t.mock.timers.enable({ apis: ["setInterval"] });
		let latest = 10000;
		let mayEvict = true;
		let reads = 0;
		const h = await mount(
			generic(
				async (_mode, cursor) => {
					reads++;
					return page((cursor ?? latest + 1) - 50);
				},
				{
					canEvict: () => mayEvict,
					poll: operation === "poll",
				},
			),
		);
		try {
			await until(() => h.query.isSuccess);
			for (let i = 0; i < 5; i++) {
				await act(async () => {
					await h.query.fetchNextPage();
				});
				// A resolved fetch can precede the observer's committed page count.
				// Wait before the next fetch so it cannot reuse a stale cursor.
				await until(
					() => h.query.data.pages.length === i + 2 && !h.query.isFetching,
				);
			}
			await until(() => h.query.data.pages.length === 6);
			assert.equal(reads, 6, "all six pages were read, not cancelled");
			assert.equal(h.query.data.pages.length, 6);
			assert.equal(h.query.replies.at(-1).seq, 10000);
			mayEvict = false;
			latest = 10001;
			await act(async () => {
				if (operation === "poll") t.mock.timers.tick(8000);
				else if (operation === "post-send invalidation")
					await h.client.invalidateQueries({ queryKey: key });
				else await h.query.refetch();
			});
			await until(
				() => h.query.replies.at(-1)?.seq === 10001 && !h.query.isFetching,
			);
			assert.equal(reads, 12, "refresh read all six cached pages");
			assert.equal(h.query.data.pages.length, 6);
			assert.equal(h.query.replies.length, 300);
			assert.equal(h.query.isError, false);
			// Same-code positive control: allowing eviction cannot be necessary
			// for an ordinary refresh to admit the next arrival either.
			mayEvict = true;
			latest = 10002;
			await act(async () => {
				await h.query.refetch();
			});
			await until(() => h.query.replies.at(-1)?.seq === 10002);
		} finally {
			await h.close();
			if (operation === "poll") t.mock.timers.reset();
		}
	});
}

test("conflicting IDs inside the initial page are refused before private cache admission", async () => {
	const invalid = page(9951);
	invalid.replies[1] = { ...invalid.replies[1], id: invalid.replies[0].id };
	let response = invalid;
	const h = await mount(generic(async () => response));
	try {
		await until(() => h.query.isSuccess || h.query.isError);
		assert.equal(h.query.isError, true);
		assert.equal(h.query.data, undefined);
		assert.equal(h.query.replies.length, 0);
		assert.equal(h.client.getQueryData([...key, "desc"]), undefined);
		response = page(9951);
		await act(async () => {
			await h.query.refetch();
		});
		await until(() => h.query.isSuccess);
		assert.equal(h.query.replies.length, 50);
		assert.equal(h.query.data.pages[0].replies.length, 50);
	} finally {
		await h.close();
	}
});

const AUDIT_THREAD_LABEL = /50 replies.*Last reply/;

// Exercise the audited panel, real transport/query, and browser-independent
// accessibility state. Storybook separately proves real responsive geometry.
test("owner audit thread pane opens lazily, refreshes thread-only activity, and fails closed", async () => {
	let response = page(9951);
	let denied = false;
	const calls = [];
	window.api = {
		desktop: {
			request: async (input) => {
				calls.push(input);
				return denied
					? {
							status: 403,
							kind: "json",
							body: { status: 403, detail: "Synthetic refusal" },
						}
					: {
							status: 200,
							kind: "json",
							body: { status: 200, result: response },
						};
			},
		},
	};
	const conversation = {
		id: CID,
		tenant_id: TENANT,
		kind: "dm",
		members: [],
		agent: {
			account_id: "acct_agent_fixture",
			display_label: "Agent",
			state: "active",
			joined_seq: 1,
		},
	};
	const scope = { accountId: OWNER, tenantId: TENANT };
	let messages = [
		{
			...rootMessage,
			reply_count: 50,
			reply_participants: ["Aida"],
			last_reply_at: "2026-11-29T20:00:00Z",
			thread_unread_count: 9,
		},
	];
	// Seeded authority is observed via the cache, not a mounted useQuery in this
	// fixture. Keep those seeds until the explicit client.clear() in finally.
	const client = new m.QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
		},
	});
	client.setQueryData(m.radientUserKeys.user(), {
		account: { id: OWNER, email: "fixture@example.invalid" },
	});
	client.setQueryData(m.teamBridgeKeys.statusFor(OWNER), {
		account_id: OWNER,
		state: "ready",
		read_only: false,
		local: { enabled: true },
	});
	let headerRefreshes = 0;
	const host = document.createElement("div");
	document.body.append(host);
	const reactRoot = createRoot(host);
	const draw = () =>
		React.createElement(
			m.QueryClientProvider,
			{ client },
			React.createElement(m.OwnerAuditPanelView, {
				conversation,
				attachmentScope: scope,
				messages,
				state: "ready",
				retry() {
					headerRefreshes++;
				},
				readerAccountId: OWNER,
			}),
		);
	const viewport = () => host.querySelector("[data-audit-reply-window]");
	const replies = () => [
		...(viewport()?.querySelectorAll(
			"[data-thread-replies] [data-message-id]",
		) ?? []),
	];
	try {
		await act(async () => reactRoot.render(draw()));
		const opener = host.querySelector("[data-thread-row]");
		const outer = host.querySelector("[data-audit-timeline]");
		assert.ok(opener && outer.contains(opener));
		assert.match(opener.getAttribute("aria-label"), AUDIT_THREAD_LABEL);
		assert.ok(opener.querySelector("[data-thread-face]"));
		assert.equal(opener.hasAttribute("data-unread"), false);
		assert.equal(opener.getAttribute("aria-expanded"), "false");
		assert.equal(calls.length, 0, "closed rows must not fetch bodies");
		// JSDOM has no layout; model the timeline's live edge and its retained
		// root, then prove opening the pane holds that timeline across arrivals.
		let scrollTop = 600;
		const writes = [];
		Object.defineProperties(outer, {
			clientHeight: { get: () => 600 },
			scrollHeight: { get: () => 1200 + (messages.length - 1) * 52 },
			scrollTop: {
				get: () => scrollTop,
				set: (value) => {
					writes.push(value);
					scrollTop = value;
				},
			},
		});
		outer.getBoundingClientRect = () => ({
			top: 100,
			bottom: 700,
			height: 600,
		});
		opener.closest("[data-message-id]").getBoundingClientRect = () => ({
			top: 760 - scrollTop,
			bottom: 800 - scrollTop,
			height: 40,
		});
		await act(async () => outer.dispatchEvent(new window.Event("scroll")));
		await act(async () => {
			opener.focus();
			opener.click();
		});
		await until(() => replies().length === 50);
		const pane = viewport().closest("aside");
		const close = pane.querySelector("[data-thread-close]");
		assert.equal(document.activeElement, close);
		assert.equal(opener.getAttribute("aria-expanded"), "true");
		assert.equal(
			outer.contains(pane),
			false,
			"pane is outside the timeline scrollport",
		);
		assert.ok(viewport().querySelector(`[data-message-id="${ROOT}"]`));
		assert.deepEqual(
			replies().map((reply) => reply.dataset.messageId),
			response.replies.map((reply) => reply.id),
		);
		assert.equal(pane.querySelector("textarea"), null);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].limit, 50);
		assert.equal(calls[0].tenant_id, TENANT);
		assert.equal(calls[0].expected_account_id, OWNER);
		assert.equal(calls[0].message_id, ROOT);
		assert.equal(calls[0].order, "desc");
		assert.ok(pane.textContent.includes("Load older replies"));

		writes.length = 0;
		messages = [
			...messages,
			{
				...rootMessage,
				id: "bcmsg_parent_arrival",
				seq: 10001,
				reply_count: 0,
			},
		];
		await act(async () => reactRoot.render(draw()));
		assert.equal(scrollTop, 600);
		assert.ok(
			writes.every((value) => value === 600),
			"the held timeline must not jump before restoring its anchor",
		);

		// Chronologically old root, new reply, and unchanged roots array. A
		// conversation Refresh must explicitly reopen the newest reply window.
		response = page(9952);
		const headerRefresh = [
			...host.querySelectorAll("section header button"),
		].find((button) => button.textContent === "Refresh");
		await act(async () => headerRefresh.click());
		await until(
			() => replies().at(-1)?.dataset.messageId === "bcmsg_reply00010001",
		);
		assert.equal(
			viewport().closest("aside"),
			pane,
			"refresh keeps the thread open",
		);
		assert.equal(headerRefreshes, 1);
		assert.equal(calls.at(-1).before_seq, undefined);

		const replyRefresh = () =>
			[...pane.querySelectorAll("button")].find(
				(button) => button.textContent === "Refresh",
			);
		response = page(2, 0, { has_more: false, next_before_seq: undefined });
		await act(async () => replyRefresh().click());
		await until(() =>
			viewport().textContent.includes("No replies in this audit window."),
		);
		assert.equal(replies().length, 0);

		// A reply-route refusal is distinct from an empty window and cannot
		// continue showing the root or any body retained from the successful read.
		denied = true;
		await act(async () => replyRefresh().click());
		await until(() => pane.querySelector('[role="alert"]'));
		assert.ok(
			pane.textContent.includes(
				"You do not have access to this audited history.",
			),
		);
		assert.equal(viewport().querySelector("[data-message-id]"), null);
		assert.equal(replyRefresh(), undefined);
		assert.equal(calls.length, 4);
		assert.ok(
			calls.every((call) => call.op === "team_bridge.owner_audit.replies"),
		);
		await act(async () => {
			close.focus();
			close.dispatchEvent(
				new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
			);
		});
		assert.equal(viewport(), null);
		assert.equal(opener.getAttribute("aria-expanded"), "false");
		assert.equal(document.activeElement, opener);
	} finally {
		await act(async () => reactRoot.unmount());
		client.clear();
		host.remove();
	}
});

test("thread read retry helpers retry 429/5xx/transport up to 2 times and never auth or negotiation errors", () => {
	const err429 = new m.DesktopControlError(429, "rate limited");
	assert.equal(m.isRetryableThreadReadError(err429), true);
	assert.equal(
		m.isRetryableThreadReadError(new m.DesktopControlError(503, "down")),
		true,
	);
	assert.equal(
		m.isRetryableThreadReadError(new m.DesktopControlError(null, "transport")),
		true,
	);
	for (const status of [400, 401, 403, 404, 409, 422]) {
		assert.equal(
			m.isRetryableThreadReadError(
				new m.DesktopControlError(status, "refused"),
			),
			false,
			String(status),
		);
		assert.equal(
			m.threadReadRetry(0, new m.DesktopControlError(status, "refused")),
			false,
		);
	}
	assert.equal(
		m.isRetryableThreadReadError(
			new m.DesktopControlError(422, "bad", undefined, "invalid_request"),
		),
		false,
	);
	// UnsupportedReplyWindow (missing order echo) is never retried.
	let unsupported;
	try {
		m.admitReplyWindow({ root: rootMessage, replies: [], has_more: false });
	} catch (error) {
		unsupported = error;
	}
	assert.ok(unsupported);
	assert.equal(m.isRetryableThreadReadError(unsupported), false);
	assert.equal(
		m.isRetryableThreadReadError(
			new Error("Team Bridge read authority changed"),
		),
		false,
	);
	assert.equal(
		m.isRetryableThreadReadError(
			Object.assign(new Error("aborted"), { name: "AbortError" }),
		),
		false,
	);

	// Bounded to 2 retries (failureCount 0 and 1 retry; 2 stops).
	assert.equal(m.threadReadRetry(0, err429), true);
	assert.equal(m.threadReadRetry(1, err429), true);
	assert.equal(m.threadReadRetry(2, err429), false);

	// Delay honours server retry_after_seconds or retryAfterMs within 1s..30s, else 1s/2s.
	assert.equal(
		m.threadReadRetryDelay(
			1,
			new m.DesktopControlError(429, "slow", undefined, undefined, undefined, {
				retry_after_seconds: 5,
			}),
		),
		5000,
	);
	assert.equal(
		m.threadReadRetryDelay(
			1,
			new m.DesktopControlError(429, "slow", undefined, undefined, undefined, {
				retry_after_seconds: 120,
			}),
		),
		30000,
	);
	assert.equal(
		m.threadReadRetryDelay(
			1,
			new m.DesktopControlError(429, "slow", undefined, undefined, 2500),
		),
		2500,
	);
	assert.equal(m.threadReadRetryDelay(1, err429), 1000);
	assert.equal(m.threadReadRetryDelay(2, err429), 2000);
});

test("thread read retry wiring retries an initial 429 then succeeds and never retries 401/403/422", async () => {
	let calls429 = 0;
	const h = await mount(
		generic(
			async () => {
				calls429 += 1;
				if (calls429 === 1)
					throw new m.DesktopControlError(429, "rate limited");
				return page(9951);
			},
			{ retry: m.threadReadRetry, retryDelay: () => 0 },
		),
	);
	try {
		await until(() => h.query.isSuccess);
		assert.equal(calls429, 2, "one 429 retried once then succeeded");
		assert.equal(h.query.mode, "desc");
	} finally {
		await h.close();
	}

	for (const [status, code] of [
		[401, undefined],
		[403, undefined],
		[422, "invalid_request"],
	]) {
		const modes = [];
		const h2 = await mount(
			generic(
				async (mode) => {
					modes.push(mode);
					throw new m.DesktopControlError(status, "refused", undefined, code);
				},
				{ retry: m.threadReadRetry, retryDelay: () => 0 },
			),
		);
		try {
			await until(() => h2.query.isError);
			assert.deepEqual(
				modes,
				status === 422 ? ["desc", "legacy"] : ["desc"],
				`status ${status} mode attempts never retried`,
			);
		} finally {
			await h2.close();
		}
	}
});

test("failed background refetch/poll keeps admitted root and replies for 429/5xx/transport, never for 401/403/409", async () => {
	for (const [error, retain] of [
		[new m.DesktopControlError(429, "rate limited"), true],
		[new m.DesktopControlError(503, "unavailable"), true],
		[new m.DesktopControlError(null, "transport"), true],
		[new m.DesktopControlError(401, "unauthorized"), false],
		[new m.DesktopControlError(403, "forbidden"), false],
		[new m.DesktopControlError(409, "owner_changed"), false],
		[new Error("Team Bridge read authority changed"), false],
	]) {
		let failWith = null;
		const h = await mount(
			generic(
				async () => {
					if (failWith) throw failWith;
					return page(9951);
				},
				{ retry: false },
			),
		);
		try {
			await until(() => h.query.isSuccess);
			failWith = error;
			await act(async () => {
				await h.query.refetch();
			});
			await until(() => h.query.isError && !h.query.isFetching);
			assert.equal(h.query.isRefetchError, true, "background refetch error");
			assert.equal(h.query.keepWindowOnError, retain, String(error?.status));
			if (retain) {
				const rootForPane =
					h.query.isError && !h.query.keepWindowOnError
						? null
						: (h.query.data?.pages[0]?.root ?? null);
				const paneState =
					h.query.isError && (!h.query.data || !h.query.keepWindowOnError)
						? "error"
						: "ready";
				assert.equal(paneState, "ready");
				assert.equal(rootForPane?.id, ROOT);
				assert.equal(h.query.replies.length, 50);
			} else {
				const rootForPane =
					h.query.isError && !h.query.keepWindowOnError
						? null
						: (h.query.data?.pages[0]?.root ?? null);
				const paneState = h.query.isPending
					? "loading"
					: h.query.isError && (!h.query.data || !h.query.keepWindowOnError)
						? "error"
						: "ready";
				assert.equal(rootForPane, null, "auth refusal drops private root");
				assert.equal(paneState, "error");
			}
			failWith = null;
			await act(async () => {
				await h.query.refetch();
			});
			await until(() => !h.query.isError);
		} finally {
			await h.close();
		}
	}
});

test("owner-audit thread window also retains its window across a transient 429 background refetch", async () => {
	let rateLimited = false;
	window.api = {
		desktop: {
			request: async () =>
				rateLimited
					? {
							status: 429,
							kind: "json",
							body: {
								status: 429,
								detail: { code: "rate_limited", message: "slow down" },
							},
						}
					: {
							status: 200,
							kind: "json",
							body: { status: 200, result: page(9951) },
						},
		},
	};
	const h = await mount(() =>
		m.useOwnerAuditReplies({ accountId: OWNER, tenantId: TENANT }, CID, ROOT),
	);
	try {
		await until(() => h.query.isSuccess);
		rateLimited = true;
		await act(async () => {
			await h.query.refetch();
		});
		await until(() => h.query.isError && !h.query.isFetching);
		assert.equal(h.query.keepWindowOnError, true);
		assert.equal(h.query.data.pages[0].root.id, ROOT);
		assert.equal(h.query.replies.length, 50);
	} finally {
		await h.close();
	}
});

test("showOlderPageFailure gates inline older-page failure banners on an actual fetchNextPage error (shared member + owner-audit predicate)", () => {
	// Background refetch failure retains the cached window (`keepWindowOnError`
	// true) but must NEVER raise the inline older-page alert (`Try again` calls
	// `fetchNextPage`, which cannot retry a failed background refetch).
	assert.equal(
		m.showOlderPageFailure({
			isFetchNextPageError: false,
			keepWindowOnError: true,
		}),
		false,
	);
	// Real failed `fetchNextPage` with retained window shows its own retry.
	assert.equal(
		m.showOlderPageFailure({
			isFetchNextPageError: true,
			keepWindowOnError: true,
		}),
		true,
	);
	// Non-retained failures (auth refusal / initial load) use the full error state.
	assert.equal(
		m.showOlderPageFailure({
			isFetchNextPageError: true,
			keepWindowOnError: false,
		}),
		false,
	);
	assert.equal(
		m.showOlderPageFailure({
			isFetchNextPageError: false,
			keepWindowOnError: false,
		}),
		false,
	);
});

test("OwnerAuditPanelView renders no inline AuditFailure banner on background 429 refetch, keeps it for failed fetchNextPage", async () => {
	const auditPage = page(9951);
	let rateLimitInitial = false;
	let failOlderPage = false;
	const calls = [];
	window.api = {
		desktop: {
			request: async (input) => {
				calls.push(input);
				if (input.op === "team_bridge.owner_audit.replies") {
					if (rateLimitInitial && input.before_seq === undefined)
						return {
							status: 429,
							kind: "json",
							body: {
								status: 429,
								detail: { code: "rate_limited", message: "slow down" },
							},
						};
					if (failOlderPage && input.before_seq !== undefined)
						return {
							status: 503,
							kind: "json",
							body: {
								status: 503,
								detail: { code: "unavailable", message: "unavailable" },
							},
						};
					if (input.before_seq !== undefined)
						return {
							status: 200,
							kind: "json",
							body: { status: 200, result: page(9901, 50) },
						};
				}
				return {
					status: 200,
					kind: "json",
					body: { status: 200, result: auditPage },
				};
			},
		},
	};
	const conversation = {
		id: CID,
		tenant_id: TENANT,
		kind: "dm",
		members: [],
		agent: {
			account_id: "acct_agent_fixture",
			display_label: "Agent",
			state: "active",
			joined_seq: 1,
		},
	};
	const scope = { accountId: OWNER, tenantId: TENANT };
	const messages = [
		{
			...rootMessage,
			reply_count: 50,
			reply_participants: ["Aida"],
			last_reply_at: "2026-11-29T20:00:00Z",
			thread_unread_count: 0,
		},
	];
	const client = new m.QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
		},
	});
	client.setQueryData(m.radientUserKeys.user(), {
		account: { id: OWNER, email: "fixture@example.invalid" },
	});
	client.setQueryData(m.teamBridgeKeys.statusFor(OWNER), {
		account_id: OWNER,
		state: "ready",
		read_only: false,
		local: { enabled: true },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const reactRoot = createRoot(host);
	const viewport = () => host.querySelector("[data-audit-reply-window]");
	const replies = () => [
		...(viewport()?.querySelectorAll(
			"[data-thread-replies] [data-message-id]",
		) ?? []),
	];
	const untilAudit = async (check, label) => {
		for (let i = 0; i < 250; i++) {
			if (check()) return;
			await act(async () => new Promise((r) => setTimeout(r, 10)));
		}
		assert.ok(check(), label);
	};
	try {
		await act(async () =>
			reactRoot.render(
				React.createElement(
					m.QueryClientProvider,
					{ client },
					React.createElement(m.OwnerAuditPanelView, {
						conversation,
						attachmentScope: scope,
						messages,
						state: "ready",
						retry() {},
						readerAccountId: OWNER,
					}),
				),
			),
		);
		const opener = host.querySelector("[data-thread-row]");
		await act(async () => {
			opener.focus();
			opener.click();
		});
		await untilAudit(() => replies().length === 50, "50 replies loaded");
		const pane = viewport().closest("aside");
		assert.equal(pane.querySelector('[role="alert"]'), null);

		const threadQuery = () =>
			client
				.getQueryCache()
				.findAll({
					predicate: (q) =>
						Array.isArray(q.queryKey) &&
						q.queryKey.includes("owner-audit") &&
						q.queryKey.includes("replies"),
				})
				.find((q) => q.getObserversCount() > 0);

		// Background refetch fails 429: window retained, NO inline AuditFailure alert.
		rateLimitInitial = true;
		await act(async () => {
			await client.refetchQueries({
				predicate: (q) =>
					Array.isArray(q.queryKey) &&
					q.queryKey.includes("owner-audit") &&
					q.queryKey.includes("replies"),
			});
		});
		await untilAudit(
			() =>
				threadQuery()?.state.status === "error" &&
				threadQuery()?.state.fetchStatus === "idle",
			"background refetch reached error state",
		);
		await act(async () => new Promise((r) => setTimeout(r, 20)));
		assert.equal(replies().length, 50, "cached audit replies remain painted");
		assert.equal(
			pane.querySelector('[role="alert"]'),
			null,
			"no inline AuditFailure banner on background 429 refetch",
		);

		// Restore a clean healthy baseline before testing fetchNextPage.
		rateLimitInitial = false;
		await act(async () => {
			await client.refetchQueries({
				predicate: (q) =>
					Array.isArray(q.queryKey) &&
					q.queryKey.includes("owner-audit") &&
					q.queryKey.includes("replies"),
			});
		});
		await untilAudit(
			() =>
				threadQuery()?.state.status === "success" &&
				threadQuery()?.state.fetchStatus === "idle",
			"thread window healthy again",
		);

		// Failed fetchNextPage (503 older page): inline AuditFailure DOES render and
		// its Try again retries `fetchNextPage` (not `refetch`).
		const loadOlder = [...pane.querySelectorAll("button")].find(
			(b) => b.textContent === "Load older replies",
		);
		assert.ok(loadOlder, "Load older replies button available");
		failOlderPage = true;
		await act(async () => {
			loadOlder.click();
		});
		await untilAudit(
			() =>
				threadQuery()?.state.status === "error" &&
				threadQuery()?.state.fetchStatus === "idle",
			"fetchNextPage settled in error state",
		);
		await act(async () => new Promise((r) => setTimeout(r, 20)));
		const inlineAlert = [...pane.querySelectorAll('[role="alert"]')].find(
			(el) => !el.closest("[data-thread-replies]"),
		);
		assert.ok(
			inlineAlert,
			`inline AuditFailure banner appears after failed fetchNextPage (full error block absent); replies=${replies().length}`,
		);
		assert.equal(
			replies().length,
			50,
			"existing rows stay painted with banner",
		);
		const retryBtn = [...inlineAlert.querySelectorAll("button")].find(
			(b) => b.textContent === "Try again",
		);
		assert.ok(retryBtn, "inline banner has Try again retry");
		const olderCallsBefore = calls.filter(
			(c) =>
				c.op === "team_bridge.owner_audit.replies" &&
				c.before_seq !== undefined,
		).length;
		failOlderPage = false;
		await act(async () => {
			retryBtn.click();
		});
		await untilAudit(
			() => replies().length === 100,
			"Try again fetchNextPage loads the older page",
		);
		const olderCallsAfter = calls.filter(
			(c) =>
				c.op === "team_bridge.owner_audit.replies" &&
				c.before_seq !== undefined,
		).length;
		assert.ok(olderCallsAfter > olderCallsBefore);
		await untilAudit(
			() =>
				[...pane.querySelectorAll('[role="alert"]')].every((el) =>
					el.closest("[data-thread-replies]"),
				),
			"inline banner clears once older page succeeds",
		);
	} finally {
		await act(async () => reactRoot.unmount());
		client.clear();
		host.remove();
		window.api = undefined;
	}
});
