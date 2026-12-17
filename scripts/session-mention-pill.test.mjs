/**
 * Unit & jsdom tests for inline session-mention pills:
 *  - Pure href parser & label precedence (`parseSessionHref`, `isSessionScheme`,
 *    `SESSION_HREF_HINT`, `extractMentionLabelText`, `resolveSessionMentionLabel`)
 *  - URL sanitization (`LINK_URL_TRANSFORM`)
 *  - Markdown integration (`MarkdownRenderer`, `StreamingMarkdown`,
 *    `ProjectMarkdown`, passive boundary on `TeamBridgeMarkdown`)
 *  - Performance isolation (O(1) `sessionsById[id]` selector, zero parent /
 *    sibling re-renders on unrelated updates, zero network fetches)
 *  - Live status states & transitions, truncation & `LinkToolkit` non-collision
 *  - Click navigation & `selectionTouches` drag-select guard
 *  - Lazy hover card details, fallback card, Copy ID, keyboard navigation,
 *    capture-phase scroll dismissal, and cross-pill hover coordination with
 *    `CodeRequestPill`
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, afterEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { Profiler, act } from "react";

const ROOT = resolve(import.meta.dirname, "..");

const bootstrap = new JSDOM("<!doctype html>", { url: "http://localhost/" });
const savedGlobals = {
	Event: globalThis.Event,
	CustomEvent: globalThis.CustomEvent,
};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
globalThis.localStorage = bootstrap.window.localStorage;
globalThis.sessionStorage = bootstrap.window.sessionStorage;
globalThis.getComputedStyle = bootstrap.window.getComputedStyle;
globalThis.NodeFilter = bootstrap.window.NodeFilter;
globalThis.Node = bootstrap.window.Node;
globalThis.Element = bootstrap.window.Element;
globalThis.HTMLElement = bootstrap.window.HTMLElement;
globalThis.Event = bootstrap.window.Event;
globalThis.CustomEvent = bootstrap.window.CustomEvent;
if (typeof globalThis.ResizeObserver === "undefined") {
	globalThis.ResizeObserver = class ResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	};
}
if (typeof globalThis.DOMRect === "undefined") {
	globalThis.DOMRect = class DOMRect {
		constructor(x = 0, y = 0, width = 0, height = 0) {
			this.x = x;
			this.y = y;
			this.width = width;
			this.height = height;
			this.top = y;
			this.left = x;
			this.right = x + width;
			this.bottom = y + height;
		}
		static fromRect(rect = {}) {
			return new DOMRect(rect.x, rect.y, rect.width, rect.height);
		}
	};
}
const { createRoot } = await import("react-dom/client");
after(() => {
	bootstrap.window.close();
	globalThis.Event = savedGlobals.Event;
	globalThis.CustomEvent = savedGlobals.CustomEvent;
	for (const name of [
		"IS_REACT_ACT_ENVIRONMENT",
		"window",
		"document",
		"localStorage",
		"sessionStorage",
		"getComputedStyle",
		"NodeFilter",
		"Node",
		"Element",
		"HTMLElement",
		"ResizeObserver",
		"DOMRect",
	]) {
		Reflect.deleteProperty(globalThis, name);
	}
});

// Bundle pure parser module alone to guarantee zero React/DOM dependencies.
const parserBundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/features/chat/lib/session-mentions";',
		resolveDir: ROOT,
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	logLevel: "silent",
});
const parserMod = await import(
	`data:text/javascript;base64,${Buffer.from(parserBundle.outputFiles[0].text).toString("base64")}`
);
const {
	SESSION_HREF_HINT,
	isSessionScheme,
	parseSessionHref,
	extractMentionLabelText,
	resolveSessionMentionLabel,
} = parserMod;

// Bundle shipped renderer components into a temp file under `node_modules/.cache`
// so externalized React/ReactDOM imports resolve to this process's React copy.
const EXTERNAL_REACT = /^(react|react-dom)(\/.*)?$/;
const BARE_SPECIFIER = /^[^./]/;
const CACHE_ROOT = join(ROOT, "node_modules", ".cache");
mkdirSync(CACHE_ROOT, { recursive: true });
const CACHE = mkdtempSync(
	join(CACHE_ROOT, `session-mention-pill-${process.pid}-`),
);
after(() => rmSync(CACHE, { recursive: true, force: true }));

const uiBundle = await build({
	stdin: {
		contents: [
			'export { SessionMentionPill, resolveSessionMentionStatus } from "./src/renderer/src/features/chat/components/session-mention-pill";',
			'export { QueryClient, QueryClientProvider } from "@tanstack/react-query";',
			'export { MemoryRouter } from "react-router-dom";',
			'export { radientUserKeys, beginRadientAuthoritySignOut } from "@shared/hooks/radient-account-authority";',
			'export { desktopKeys } from "@shared/api/local-operator/desktop-hooks";',
			'export { teamBridgeKeys } from "@features/team-bridge/team-bridge-keys";',
			'export { ProjectUpdates } from "@features/projects/components/project-updates";',
			'export { bridgeRootSummary } from "@features/team-bridge/use-bridge-mention";',
			'export { TEAM_BRIDGE_ALL_SCOPE } from "@features/team-bridge/team-bridge-model";',
			'export { SessionNavigatorProvider } from "./src/renderer/src/features/chat/context/session-navigator-context";',
			'export { MarkdownRenderer, StreamingMarkdown, LINK_URL_TRANSFORM } from "./src/renderer/src/features/chat/components/markdown-renderer";',
			'export { ProjectMarkdown } from "./src/renderer/src/features/projects/project-markdown";',
			'export { TeamBridgeMarkdown } from "./src/renderer/src/features/team-bridge/team-bridge-markdown";',
			'export { CodeRequestPill } from "./src/renderer/src/features/code-review/components/code-request-pill";',
			'export { parseCodeRequestUrl } from "./src/renderer/src/features/code-review/code-request-url";',
			'export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";',
		].join("\n"),
		resolveDir: ROOT,
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	mainFields: ["module", "main"],
	conditions: ["import", "module", "default"],
	define: { "import.meta.env": "__viteEnv" },
	banner: {
		js: 'const __viteEnv = { VITE_LOCAL_OPERATOR_API_URL: "http://127.0.0.1:45998" };',
	},
	write: false,
	plugins: [
		{
			name: "react-stays-out",
			setup(builder) {
				builder.onResolve({ filter: BARE_SPECIFIER }, (args) =>
					EXTERNAL_REACT.test(args.path)
						? { path: args.path, external: true }
						: null,
				);
			},
		},
	],
	alias: {
		"@shared": join(ROOT, "src/renderer/src/shared"),
		"@features": join(ROOT, "src/renderer/src/features"),
		"@assets": join(ROOT, "src/renderer/src/assets"),
	},
	loader: {
		".css": "empty",
		".png": "empty",
		".svg": "empty",
		".woff2": "empty",
	},
	logLevel: "silent",
});
const uiOutfile = join(CACHE, "bundle.mjs");
writeFileSync(uiOutfile, uiBundle.outputFiles[0].text);
const uiMod = await import(pathToFileURL(uiOutfile).href);
const {
	SessionMentionPill,
	resolveSessionMentionStatus,
	SessionNavigatorProvider,
	MarkdownRenderer,
	StreamingMarkdown,
	LINK_URL_TRANSFORM,
	ProjectMarkdown,
	TeamBridgeMarkdown,
	CodeRequestPill,
	parseCodeRequestUrl,
	useCanonicalSessionsStore,
} = uiMod;

const SESSION_SCHEME_TEST_RE = /^session:/i;

const makeSessionRow = (overrides = {}) => ({
	session_id: "sess_alpha01",
	title: "Deploy release pipeline",
	cwd: "/Users/tester/workspace/app",
	updated_at: Math.floor(Date.now() / 1000) - 180,
	preview: "Checked CI status and staged the release notes.",
	status: { code: "recent", label: "Recent" },
	archived: false,
	...overrides,
});

const seedSessions = (rows) => {
	const sessionsById = Object.create(null);
	for (const row of rows) {
		sessionsById[row.session_id] = row;
	}
	act(() => {
		useCanonicalSessionsStore.setState({
			sessions: rows,
			sessionsById,
		});
	});
};

const mountedRoots = [];
const renderInto = (element) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(element);
	});
	mountedRoots.push({ root, container });
	return container;
};

const unmountAll = async () => {
	await act(async () => {
		await new Promise((resolveTick) => setImmediate(resolveTick));
	});
	while (mountedRoots.length > 0) {
		const { root, container } = mountedRoots.pop();
		act(() => {
			root.unmount();
		});
		container.remove();
	}
	document.body.innerHTML = "";
	seedSessions([]);
	act(() => {
		useCanonicalSessionsStore.setState({ temporaryChats: false });
	});
};

afterEach(unmountAll);

/* ---- 1. Pure parser & label resolution ---------------------------------- */

test("parseSessionHref enforces the shared cross-surface session:// contract", () => {
	assert.equal(parseSessionHref("session://abc123"), "abc123");
	assert.equal(parseSessionHref("SESSION://AbC_1-9"), "AbC_1-9");
	assert.equal(parseSessionHref("Session://a"), "a");
	const maxId = `A${"b9_-".repeat(15)}123`;
	assert.equal(maxId.length, 64);
	assert.equal(parseSessionHref(`session://${maxId}`), maxId);
	assert.equal(SESSION_HREF_HINT.test("SESSION://abc"), true);
	assert.equal(SESSION_HREF_HINT.test("https://example.com"), false);

	const rejected = [
		"",
		"session://",
		`session://${"a".repeat(65)}`,
		"session://-leading-dash",
		"session://_leading_underscore",
		"session://a/b",
		"session:///abc",
		"session://abc/",
		"session://.",
		"session://..",
		"session://../etc",
		"session://a.b",
		"session://abc?foo=1",
		"session://abc#frag",
		"session://abc%20def",
		"session://%2e%2e",
		" session://abc",
		"session://abc ",
		"session://a b",
		"session://abc\n",
		"session://abc\u0000",
		"\tsession://abc",
		"session:abc123",
		"session:javascript:alert(1)",
		"https://example.com/session/abc",
		"file:///tmp/session",
	];
	for (const input of rejected) {
		assert.equal(
			parseSessionHref(input),
			null,
			`Expected ${JSON.stringify(input)} to be rejected`,
		);
	}
});

test("isSessionScheme intercepts both valid and malformed session: hrefs", () => {
	for (const href of [
		"session://abc123",
		"SESSION://../etc",
		"session:foo",
		"  session:javascript:alert(1)",
	]) {
		assert.equal(isSessionScheme(href), true, href);
	}
	for (const href of [
		"https://example.com",
		"file:///tmp/a.txt",
		"sessions://abc",
		"/chat/abc",
		"",
	]) {
		assert.equal(isSessionScheme(href), false, href);
	}
});

test("resolveSessionMentionLabel applies live title > markdown label > short ID precedence", () => {
	assert.equal(
		resolveSessionMentionLabel(
			{ title: "  Live Title  " },
			"Markdown Label",
			"abcdef123456",
		),
		"Live Title",
	);
	assert.equal(
		resolveSessionMentionLabel(
			{ name: "Wire Name" },
			"Markdown Label",
			"abcdef123456",
		),
		"Wire Name",
	);
	assert.equal(
		resolveSessionMentionLabel(
			{ title: "   " },
			"  Markdown Label  ",
			"abcdef123456",
		),
		"Markdown Label",
	);
	assert.equal(
		resolveSessionMentionLabel(undefined, "Markdown Label", "abcdef123456"),
		"Markdown Label",
	);
	assert.equal(
		resolveSessionMentionLabel(undefined, "   ", "abcdef123456"),
		"abcdef12",
	);
	assert.equal(resolveSessionMentionLabel(null, null, "short"), "short");

	assert.equal(
		extractMentionLabelText([
			"Prefix ",
			{ props: { children: ["Bold ", { props: { children: 42 } }] } },
		]),
		"Prefix Bold 42",
	);
});

/* ---- 2. URL sanitization & Markdown integration ------------------------- */

test("Bridge references accept only canonical opaque IDs and never become external or image URLs", () => {
	const conversation = "bridge://bcv_1234abcd";
	const root = `${conversation}/bcmsg_0`;
	const reply = `${root}/bcmsg_a`;
	for (const href of [
		conversation,
		root,
		reply,
		`bridge://bcv_${"a".repeat(64)}/bcmsg_${"9".repeat(64)}`,
	]) {
		assert.equal(LINK_URL_TRANSFORM(href, "href"), href);
		assert.equal(LINK_URL_TRANSFORM(href, "src"), "");
	}
	for (const href of [
		"bridge://bcv_short",
		"BRIDGE://bcv_1234abcd",
		"bridge://bcv_abCD1234",
		`bridge://bcv_${"a".repeat(65)}`,
		`${conversation}/bcmsg_${"1".repeat(65)}`,
		`${conversation}/%62cmsg_a`,
		`${conversation}/bcmsg_`,
		`${root}/bcmsg_0`,
		`${reply}/bcmsg_b`,
		`${root}#resolved`,
		`${root}?tenant=other`,
		`${root}/..`,
		`${conversation}/`,
	]) {
		assert.equal(LINK_URL_TRANSFORM(href, "href"), "", href);
	}
	const content = `[plain](${root}) [bad](${root}?status=firing) bcv_1234abcd`;
	for (const element of [
		React.createElement(MarkdownRenderer, { content, bridgeMentions: true }),
		React.createElement(ProjectMarkdown, null, content),
	]) {
		const node = renderInto(element);
		assert.equal(node.querySelector("a"), null);
		assert.equal(node.textContent, "plain bad bcv_1234abcd");
	}
});

async function mountBridgeMentions(
	t,
	{ paged = false, hold = null, nextPage } = {},
) {
	const {
		QueryClient,
		QueryClientProvider,
		MemoryRouter,
		teamBridgeKeys,
		radientUserKeys,
	} = uiMod;
	const client = new QueryClient({
		defaultOptions: { queries: { gcTime: 0, retry: false } },
	});
	const account = "acct_a";
	const tenant = "org_a";
	const id = "bcv_1234abcd";
	const root = "bcmsg_alert";
	const origApi = window.api;
	const originalObserver = globalThis.IntersectionObserver;
	const calls = [];
	const observers = new Set();
	globalThis.IntersectionObserver = class {
		constructor(callback) {
			this.callback = callback;
		}
		observe() {
			observers.add(this);
		}
		disconnect() {
			observers.delete(this);
		}
	};
	t.after(async () => {
		await unmountAll();
		client.clear();
		window.api = origApi;
		if (originalObserver) globalThis.IntersectionObserver = originalObserver;
		else Reflect.deleteProperty(globalThis, "IntersectionObserver");
	});
	client.setQueryData(uiMod.desktopKeys.capabilities, {
		desktop_available: true,
		features: {
			team_bridge_conversations: 1,
			team_bridge_threads: 1,
			team_bridge_conversation_owner_guard: 1,
			radient: 1,
		},
	});
	client.setQueryData(radientUserKeys.user(), { account: { id: account } });
	client.setQueryData(teamBridgeKeys.statusFor(account), {
		account_id: account,
		tenant_id: tenant,
		state: "ready",
		local: { enabled: true },
	});
	const row = {
		id,
		kind: "channel",
		tenant_id: tenant,
		status: "open",
		member: true,
		name: "Operations",
		visibility: "private",
		agent_capable: true,
		created_by: account,
		last_message_at: "2026-12-16T20:32:00Z",
		latest_seq: 3,
		last_read_seq: 3,
		unread_count: 0,
		muted: false,
		members: [],
	};
	const key = teamBridgeKeys.conversations(
		uiMod.TEAM_BRIDGE_ALL_SCOPE,
		account,
	);
	const rows = [
		row,
		{ ...row, id: "bcv_00000000", member: false },
		{ ...row, id: "bcv_11111111", tenant_id: "other" },
	];
	client.setQueryData(
		key,
		paged
			? {
					conversations: [{ ...row, id: "bcv_22222222" }],
					has_more: true,
					next_cursor: "page2",
				}
			: { conversations: rows },
	);
	const msg = {
		id: root,
		conversation_id: id,
		seq: 3,
		body: "PRIVATE DIAGNOSTICS",
		sender: {
			account_id: "integration",
			kind: "integration",
			display_label: "Monitor",
		},
		origin: "integration",
		created_at: "2026-12-16T20:32:00Z",
		alert_meta: {
			severity: "sev1",
			status: "firing",
			title: "Elevated latency",
		},
	};
	const wire = { denied: false, hold, replies: [] };
	window.api = {
		desktop: {
			request: async (req) => {
				calls.push(req);
				if (req.op === "team_bridge.conversations.list")
					return {
						status: 200,
						body: {
							result: nextPage?.(req.cursor) ?? {
								conversations: rows,
								has_more: true,
								next_cursor: "page3",
							},
						},
					};
				if (wire.denied)
					return { status: 403, body: { detail: "Not a member" } };
				const result = structuredClone({ root: msg, replies: wire.replies });
				if (wire.hold) await wire.hold;
				return { status: 200, body: { result } };
			},
		},
	};
	const content = `[**Checkout**](bridge://${id}/${root}) [reply](bridge://${id}/${root}/bcmsg_a) [foreign](bridge://bcv_00000000/${root}) [wrong org](bridge://bcv_11111111/${root})`;
	const markdown = (props) =>
		React.createElement(MarkdownRenderer, { content, ...props });
	seedSessions([
		makeSessionRow({ session_id: "local-session", locality: "local" }),
		makeSessionRow({ session_id: "remote-session", locality: "remote" }),
	]);
	const updates = ["local-session", "remote-session", "operator"].map((by) => ({
		by,
		at: msg.created_at,
		text: `[${by}](bridge://${id})`,
		attachments: [],
	}));
	const node = renderInto(
		React.createElement(
			QueryClientProvider,
			{ client },
			React.createElement(
				MemoryRouter,
				{ future: { v7_startTransition: true, v7_relativeSplatPath: true } },
				markdown({ bridgeMentions: true }),
				markdown({}),
				markdown({ bridgeMentions: true, linkify: false }),
				markdown({ bridgeMentions: true, streaming: true }),
				React.createElement(ProjectMarkdown, null, content),
				React.createElement(uiMod.ProjectUpdates, {
					updates,
					nowMs: Date.parse(msg.created_at),
				}),
			),
		),
	);
	assert.equal(calls.length, 0);
	const observe = async (visible) =>
		act(async () => {
			for (const o of observers) o.callback([{ isIntersecting: visible }]);
		});
	await observe(true);
	const settle = () =>
		act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	await settle();
	const pills = () =>
		Array.from(node.querySelectorAll("[data-lo-bridge-pill]"));
	return {
		account,
		tenant,
		id,
		root,
		node,
		msg,
		wire,
		calls,
		client,
		pills,
		settle,
		observe,
		key,
	};
}

test("Bridge duplicate chips share a preview refresh and refusal even after blur", async (t) => {
	const { msg, wire, calls, pills, settle } = await mountBridgeMentions(t);
	const both = (status) =>
		assert.deepEqual(
			pills()
				.slice(0, 2)
				.map((pill) => pill.dataset.alertStatus),
			[status, status],
		);
	both("firing");
	msg.alert_meta.status = "resolved";
	for (const denied of [false, true]) {
		wire.denied = denied;
		act(() => pills()[0].focus());
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 300));
		});
		await settle();
		assert.ok(document.querySelector("[data-lo-floating]"));
		both(denied ? undefined : "resolved");
		act(() => pills()[0].blur());
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 200));
		});
		assert.equal(document.querySelector("[data-lo-floating]"), null);
		both(denied ? undefined : "resolved");
	}
	assert.equal(
		calls.length,
		3,
		"one shared read plus one per explicit preview, none on blur",
	);
});

test("a late inline response cannot overwrite the newer reply preview or cache its excerpt", async (t) => {
	const { promise, resolve } = Promise.withResolvers();
	const { msg, wire, calls, client, pills, settle } = await mountBridgeMentions(
		t,
		{ hold: promise },
	);
	t.after(resolve);
	assert.equal(calls.length, 1);
	wire.hold = null;
	msg.alert_meta.status = "resolved";
	wire.replies = [
		{
			...msg,
			id: "bcmsg_a",
			thread_root_id: msg.id,
			seq: 4,
			alert_meta: undefined,
			origin: "human",
			sender: { kind: "human", account_id: "acct_a", display_label: "Mira" },
			body: "Only the open card may show this.",
		},
	];
	act(() => pills()[1].focus());
	await act(async () => {
		await new Promise((done) => setTimeout(done, 300));
	});
	await settle();
	assert.equal(calls.length, 2);
	assert.equal(calls[1].order, "desc");
	assert.ok(
		document
			.querySelector("[data-lo-floating]")
			?.textContent.includes(wire.replies[0].body),
	);
	await act(async () => resolve());
	await settle();
	act(() => pills()[1].blur());
	await act(async () => {
		await new Promise((done) => setTimeout(done, 200));
	});
	for (const pill of pills().slice(0, 2))
		assert.equal(pill.dataset.alertStatus, "resolved");
	assert.ok(!document.body.textContent.includes(wire.replies[0].body));
	assert.ok(
		!JSON.stringify(
			client.getQueriesData({ queryKey: uiMod.teamBridgeKeys.all }),
		).includes(wire.replies[0].body),
	);
});

test("Bridge visible IDs share a guarded continuation and stop at admitted or denied rows", async (t) => {
	const { calls, pills, settle, account, tenant, client, key } =
		await mountBridgeMentions(t, { paged: true });
	await settle();
	assert.equal(pills().length, 3);
	assert.equal(pills()[0].dataset.alertStatus, "firing");
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[0], {
		op: "team_bridge.conversations.list",
		scope: "account",
		cursor: "page2",
	});
	assert.equal(calls[1].expected_account_id, account);
	assert.equal(calls[1].tenant_id, tenant);
	assert.equal(calls[1].conversation_id, "bcv_1234abcd");
	client.setQueryData(key, { conversations: [], has_more: false });
	await settle();
	assert.equal(
		pills().length,
		0,
		"an authoritative replacement supersedes the continuation",
	);
});

for (const cycle of [true, false]) {
	test(`Bridge missing IDs stop at the ${cycle ? "cursor cycle" : "six-page deep-link budget"}`, async (t) => {
		const { calls, pills, settle } = await mountBridgeMentions(t, {
			paged: true,
			nextPage: (cursor) => ({
				conversations: [],
				has_more: true,
				next_cursor:
					cycle && cursor === "page3"
						? "page2"
						: `page${Number(cursor.slice(4)) + 1}`,
			}),
		});
		// Each continuation is commissioned after the preceding render.
		for (let i = 0; i < 6; i++) await settle();
		assert.deepEqual(
			calls.map((call) => call.cursor),
			cycle
				? ["page2", "page3"]
				: ["page2", "page3", "page4", "page5", "page6"],
		);
		assert.equal(pills().length, 0);
	});
}

test("visible local Bridge references share guarded reads, track the root, and lose private metadata on revocation", async (t) => {
	const {
		account,
		tenant,
		id,
		root,
		node,
		msg,
		calls,
		client,
		pills,
		settle,
		observe,
	} = await mountBridgeMentions(t);
	const { teamBridgeKeys, beginRadientAuthoritySignOut } = uiMod;
	assert.equal(pills().length, 3);
	assert.equal(pills()[2].textContent, "local-session");
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0], {
		op: "team_bridge.messages.replies",
		conversation_id: id,
		message_id: root,
		tenant_id: tenant,
		expected_account_id: account,
		limit: 1,
	});
	assert.ok(pills()[1].href.endsWith("thread=bcmsg_alert&message=bcmsg_a"));
	assert.equal(pills()[0].dataset.alertStatus, "firing");
	const before = pills()[0].href;
	msg.alert_meta.status = "resolved";
	await act(async () =>
		client.invalidateQueries({ queryKey: [...teamBridgeKeys.all, "mention"] }),
	);
	await settle();
	assert.equal(pills()[0].href, before);
	assert.equal(pills()[0].dataset.alertStatus, "resolved");
	const metadata = client.getQueriesData({
		queryKey: [...teamBridgeKeys.all, "mention"],
	});
	assert.ok(!JSON.stringify(metadata).includes(msg.body));
	assert.equal(
		uiMod.bridgeRootSummary({ ...msg, origin: "human" }).alert,
		null,
	);
	assert.equal(
		uiMod.bridgeRootSummary({ ...msg, thread_root_id: "bcmsg_root" }).alert,
		null,
	);
	assert.equal(
		uiMod.bridgeRootSummary({ ...msg, body: null }).alert.headline,
		"",
	);
	const selected = {
		...msg,
		alert_meta: undefined,
		origin: "human",
		sender: { display_label: "Mira" },
		body: "The **canary** [passed](https://example.org).",
	};
	assert.equal(
		uiMod.bridgeRootSummary(msg, selected).excerpt,
		"The canary passed.",
	);
	assert.equal(uiMod.bridgeRootSummary(msg, selected).sender, "Mira");
	for (const override of [
		{ body: null },
		{ origin: "integration" },
		{ delivery_states: [{ state: "held" }] },
		{ delivery_summary: { held: 1 } },
	]) {
		assert.equal(
			uiMod.bridgeRootSummary(msg, { ...selected, ...override }).excerpt,
			null,
		);
	}
	const incomplete = uiMod.bridgeRootSummary({
		...msg,
		alert_meta: { status: "unrecognized" },
	});
	assert.equal(incomplete.alert.status, "unknown");
	assert.ok(!JSON.stringify(incomplete).includes(msg.body));
	msg.id = "bcmsg_wrong";
	await act(async () =>
		client.invalidateQueries({ queryKey: [...teamBridgeKeys.all, "mention"] }),
	);
	await settle();
	assert.equal(pills()[0].dataset.alertStatus, undefined);
	await observe(false);
	assert.equal(pills().length, 0);
	await observe(true);
	await settle();
	assert.equal(pills().length, 3);
	assert.equal(pills()[2].textContent, "local-session");
	act(() => beginRadientAuthoritySignOut(client));
	assert.equal(pills().length, 0);
	for (const text of ["Firing", "Resolved", "Operations"])
		assert.ok(!node.textContent.includes(text));
});

test("LINK_URL_TRANSFORM preserves valid session:// hrefs only and blanks malformed or src", () => {
	assert.equal(
		LINK_URL_TRANSFORM("session://sess_123-A", "href"),
		"session://sess_123-A",
	);
	assert.equal(LINK_URL_TRANSFORM("SESSION://abc", "href"), "SESSION://abc");
	for (const bad of [
		"session://../etc",
		"session://a/b",
		"session://abc?q=1",
		"session://abc#frag",
		"session://abc%20d",
		"session:abc",
		" session://abc",
	]) {
		assert.equal(
			LINK_URL_TRANSFORM(bad, "href"),
			"",
			`${JSON.stringify(bad)} must be blanked`,
		);
	}
	// Never allow session:// on image/media `src`.
	assert.equal(LINK_URL_TRANSFORM("session://sess_123", "src"), "");
});

test("MarkdownRenderer renders session pills with navigator, degrades cleanly on malformed/disabled/missing context, and avoids LinkToolkit collision", () => {
	const row = makeSessionRow({
		session_id: "sess_build99",
		title: "Very long session title for truncation testing in markdown prose",
		status: { code: "busy", label: "Working" },
	});
	seedSessions([row]);
	const navigated = [];

	const container = renderInto(
		React.createElement(
			SessionNavigatorProvider,
			{ navigate: (id) => navigated.push(id) },
			React.createElement(MarkdownRenderer, {
				content:
					"Check [Fallback Label](session://sess_build99) and [Bad](../) [Evil](session://../etc) [NoSlash](session:foo).",
			}),
		),
	);

	const pills = container.querySelectorAll("a[data-lo-session-pill]");
	assert.equal(pills.length, 1);
	const pill = pills[0];
	assert.equal(pill.getAttribute("data-session-state"), "running");
	assert.equal(pill.getAttribute("href"), "#/chat/sess_build99");
	assert.equal(pill.getAttribute("target"), null);
	// LinkToolkit non-collision contract: no data-lo-kind or data-lo-target!
	assert.equal(pill.hasAttribute("data-lo-kind"), false);
	assert.equal(pill.hasAttribute("data-lo-target"), false);
	assert.ok(pill.className.includes("lo-session-pill"));
	// D3: responsive width cap stays <= 14rem on wide lanes and <= 100% in narrow columns.
	assert.ok(pill.className.includes("max-w-[min(14rem,100%)]"));
	assert.ok(pill.className.includes("min-w-0"));
	const titleSpan = pill.querySelector("span.truncate");
	assert.ok(titleSpan, "pill label must have truncate class");
	assert.equal(titleSpan.textContent, row.title);
	// Live running spinner inside pill (with forced-colors protection)
	const spinnerSvg = pill.querySelector("svg.motion-safe\\:animate-spin");
	assert.ok(spinnerSvg, "busy session must render spinning wheel");
	assert.ok(
		spinnerSvg
			.getAttribute("class")
			?.includes("forced-colors:text-[CanvasText]"),
		"status icons must honor forced-colors mode",
	);
	// D4: malformed session: links degrade to plain <span> (no <a> element at all)
	const nonPillAnchors = [...container.querySelectorAll("a")].filter(
		(a) => !a.hasAttribute("data-lo-session-pill"),
	);
	for (const anchor of nonPillAnchors) {
		assert.notEqual(
			anchor.textContent,
			"Evil",
			"malformed session://../etc must not render an <a> tag",
		);
		assert.notEqual(
			anchor.textContent,
			"NoSlash",
			"malformed session:foo must not render an <a> tag",
		);
		const href = anchor.getAttribute("href") ?? "";
		assert.equal(
			SESSION_SCHEME_TEST_RE.test(href),
			false,
			`session: scheme must never survive onto anchor href (${href})`,
		);
	}
	assert.ok(container.textContent?.includes("Evil"));
	assert.ok(container.textContent?.includes("NoSlash"));

	// D4 on user turns (`credentialCitations=true` via quoteAwareAnchor/citationAwareAnchor)
	const malformedUserTurn = renderInto(
		React.createElement(
			SessionNavigatorProvider,
			{ navigate: (id) => navigated.push(id) },
			React.createElement(MarkdownRenderer, {
				credentialCitations: true,
				content:
					"Malformed [BadPath](session://../bad) and [BadJs](session:javascript:alert(1)).",
			}),
		),
	);
	assert.equal(
		malformedUserTurn.querySelectorAll("a").length,
		0,
		"malformed session: links must render as plain <span> with no <a> tags",
	);
	assert.ok(malformedUserTurn.textContent?.includes("BadPath"));
	assert.ok(malformedUserTurn.textContent?.includes("BadJs"));

	// Widget-bearing MarkdownRenderer (`StreamingAwareAnchor` / `StreamingAwareAnchorNoPills`)
	// forwards `node` so malformed session: links degrade to plain `<span>` too.
	for (const linkify of [true, false]) {
		const widgetDoc = renderInto(
			React.createElement(
				SessionNavigatorProvider,
				{ navigate: (id) => navigated.push(id) },
				React.createElement(MarkdownRenderer, {
					linkify,
					inserts: [
						{
							offset: 0,
							node: React.createElement("div", { "data-widget": "" }, "Widget"),
						},
					],
					content:
						"Malformed [BadWidget](session://../bad) and [BadJsWidget](session:javascript:alert(1)).",
				}),
			),
		);
		assert.equal(
			widgetDoc.querySelectorAll("a").length,
			0,
			`widget-bearing MarkdownRenderer (linkify=${linkify}) must render malformed session: links as <span>`,
		);
		assert.ok(widgetDoc.textContent?.includes("BadWidget"));
		assert.ok(widgetDoc.textContent?.includes("BadJsWidget"));
	}

	// Clicking navigates atomically via SessionNavigatorProvider
	const clickEvent = new window.MouseEvent("click", {
		bubbles: true,
		cancelable: true,
	});
	act(() => {
		pill.dispatchEvent(clickEvent);
	});
	assert.equal(clickEvent.defaultPrevented, true);
	assert.deepEqual(navigated, ["sess_build99"]);

	// `linkify={false}` (`pillsEnabled=false`) degrades valid session:// to plain <span>
	const noPills = renderInto(
		React.createElement(
			SessionNavigatorProvider,
			{ navigate: (id) => navigated.push(id) },
			React.createElement(MarkdownRenderer, {
				linkify: false,
				content: "See [Build](session://sess_build99) here.",
			}),
		),
	);
	assert.equal(noPills.querySelectorAll("a[data-lo-session-pill]").length, 0);
	assert.equal(noPills.querySelectorAll("a").length, 0);
	assert.ok(noPills.textContent.includes("Build"));

	// Missing SessionNavigatorProvider degrades valid session:// to plain <span>
	const noProvider = renderInto(
		React.createElement(MarkdownRenderer, {
			content: "See [Build](session://sess_build99) here.",
		}),
	);
	assert.equal(
		noProvider.querySelectorAll("a[data-lo-session-pill]").length,
		0,
	);
	assert.equal(noProvider.querySelectorAll("a").length, 0);
	assert.ok(noProvider.textContent.includes("Build"));
});

test("StreamingMarkdown keeps open block inert and renders session pills once closed", () => {
	seedSessions([
		makeSessionRow({ session_id: "sess_stream1", title: "Streamed chat" }),
	]);
	const openEl = renderInto(
		React.createElement(
			SessionNavigatorProvider,
			{ navigate: () => {} },
			React.createElement(StreamingMarkdown, {
				content: "Working on [Old](session://sess_stream1)",
			}),
		),
	);
	assert.equal(openEl.querySelectorAll("a[data-lo-session-pill]").length, 0);

	const closedEl = renderInto(
		React.createElement(
			SessionNavigatorProvider,
			{ navigate: () => {} },
			React.createElement(StreamingMarkdown, {
				content: "Done with [Old](session://sess_stream1)\n\nNext paragraph",
			}),
		),
	);
	const pills = closedEl.querySelectorAll("a[data-lo-session-pill]");
	assert.equal(pills.length, 1);
	assert.equal(
		pills[0].querySelector("span.truncate")?.textContent,
		"Streamed chat",
	);
});

test("ProjectMarkdown renders session pills with navigator and degrades without it; TeamBridgeMarkdown stays strictly passive", () => {
	seedSessions([
		makeSessionRow({ session_id: "sess_proj1", title: "Project sync" }),
	]);
	const navigated = [];

	const proj = renderInto(
		React.createElement(
			SessionNavigatorProvider,
			{ navigate: (id) => navigated.push(id) },
			React.createElement(
				ProjectMarkdown,
				null,
				"Linked [Fallback](session://sess_proj1) and [Bad](session://../etc).",
			),
		),
	);
	const pills = proj.querySelectorAll("a[data-lo-session-pill]");
	assert.equal(pills.length, 1);
	assert.equal(
		pills[0].querySelector("span.truncate")?.textContent,
		"Project sync",
	);
	act(() => {
		pills[0].dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
	});
	assert.deepEqual(navigated, ["sess_proj1"]);

	// ProjectMarkdown without navigator provider degrades to plain span
	const projNoNav = renderInto(
		React.createElement(
			ProjectMarkdown,
			null,
			"Linked [Fallback](session://sess_proj1).",
		),
	);
	assert.equal(projNoNav.querySelectorAll("a[data-lo-session-pill]").length, 0);
	assert.equal(projNoNav.querySelectorAll("a").length, 0);

	// TeamBridgeMarkdown NEVER renders session pills in any mode
	for (const props of [{}, { passive: true }, { showDestinations: true }]) {
		const bridge = renderInto(
			React.createElement(
				SessionNavigatorProvider,
				{ navigate: () => {} },
				React.createElement(
					TeamBridgeMarkdown,
					props,
					"Untrusted [Session](session://sess_proj1).",
				),
			),
		);
		assert.equal(
			bridge.querySelectorAll("a[data-lo-session-pill]").length,
			0,
			`TeamBridgeMarkdown (${JSON.stringify(props)}) must never render session pills`,
		);
		for (const anchor of bridge.querySelectorAll("a")) {
			assert.equal(
				SESSION_SCHEME_TEST_RE.test(anchor.getAttribute("href") ?? ""),
				false,
			);
		}
	}
});

/* ---- 3. O(1) Store Isolation & Zero Fetch Proof ------------------------- */

test("updating one session re-renders only its own pill with zero sibling/parent re-renders and zero network fetches", () => {
	const row1 = makeSessionRow({
		session_id: "sess_one",
		title: "Session One",
		status: { code: "recent", label: "Recent" },
	});
	const row2 = makeSessionRow({
		session_id: "sess_two",
		title: "Session Two",
		status: { code: "recent", label: "Recent" },
	});
	seedSessions([row1, row2]);

	const origFetch = globalThis.fetch;
	let fetchCalls = 0;
	globalThis.fetch = async () => {
		fetchCalls += 1;
		throw new Error("unexpected fetch");
	};

	const counts = { parent: 0, pill1: 0, pill2: 0 };
	const Parent = () => {
		counts.parent += 1;
		return React.createElement(
			"div",
			null,
			React.createElement(
				Profiler,
				{
					id: "pill1",
					onRender: () => {
						counts.pill1 += 1;
					},
				},
				React.createElement(SessionMentionPill, {
					sessionId: "sess_one",
					fallbackLabel: "One",
				}),
			),
			React.createElement(
				Profiler,
				{
					id: "pill2",
					onRender: () => {
						counts.pill2 += 1;
					},
				},
				React.createElement(SessionMentionPill, {
					sessionId: "sess_two",
					fallbackLabel: "Two",
				}),
			),
		);
	};

	try {
		const container = renderInto(React.createElement(Parent));
		const before = { ...counts };
		assert.equal(before.parent, 1);

		// Mutate ONLY `sess_one` while preserving `sess_two`'s reference in sessionsById
		const updatedRow1 = {
			...row1,
			title: "Session One Updated",
			status: { code: "busy", label: "Working" },
		};
		act(() => {
			const prev = useCanonicalSessionsStore.getState();
			const nextById = Object.assign(Object.create(null), prev.sessionsById, {
				sess_one: updatedRow1,
			});
			useCanonicalSessionsStore.setState({
				sessions: [updatedRow1, row2],
				sessionsById: nextById,
			});
		});

		assert.deepEqual(
			counts,
			{
				parent: before.parent,
				pill1: before.pill1 + 1,
				pill2: before.pill2,
			},
			"only the updated session pill may re-render",
		);
		const pills = container.querySelectorAll("a[data-lo-session-pill]");
		assert.equal(pills[0].getAttribute("data-session-state"), "running");
		assert.equal(
			pills[0].querySelector("span.truncate")?.textContent,
			"Session One Updated",
		);
		assert.equal(pills[1].getAttribute("data-session-state"), "idle");
		assert.equal(fetchCalls, 0, "must never issue API fetches");
	} finally {
		globalThis.fetch = origFetch;
	}
});

/* ---- 4. Live Status Matrix & Drag-Selection Click Guard ----------------- */

test("SessionMentionPill reflects every live session status accurately", () => {
	const cases = [
		{
			id: "st_busy",
			row: makeSessionRow({
				session_id: "st_busy",
				status: { code: "busy", label: "Working" },
			}),
			expectedState: "running",
			expectSpinner: true,
		},
		{
			id: "st_bg",
			row: makeSessionRow({
				session_id: "st_bg",
				status: { code: "complete", label: "Complete" },
				background_work: true,
				subagents_running: 2,
			}),
			expectedState: "running",
			expectSpinner: true,
		},
		{
			id: "st_waiting",
			row: makeSessionRow({
				session_id: "st_waiting",
				status: { code: "waiting", label: "Waiting" },
			}),
			expectedState: "waiting",
		},
		{
			id: "st_approval",
			row: makeSessionRow({
				session_id: "st_approval",
				status: { code: "approval", label: "Approval needed" },
			}),
			expectedState: "approval",
			expectIconClass: "text-warning",
		},
		{
			id: "st_answer",
			row: makeSessionRow({
				session_id: "st_answer",
				status: { code: "answer", label: "Answer needed" },
			}),
			expectedState: "answer",
			expectIconClass: "text-warning",
		},
		{
			id: "st_error",
			row: makeSessionRow({
				session_id: "st_error",
				status: { code: "error", label: "Stopped with an error" },
			}),
			expectedState: "error",
			expectIconClass: "text-danger",
		},
		{
			id: "st_unread",
			row: makeSessionRow({
				session_id: "st_unread",
				status: { code: "complete", label: "Complete" },
				attention: {
					unseen: true,
					completion_token: "tok-unread-1",
					human_unread: {
						kind: "complete",
						completion_token: "tok-unread-1",
					},
				},
			}),
			expectedState: "unread",
			expectUnreadDot: true,
		},
		{
			id: "st_retained_error",
			row: makeSessionRow({
				session_id: "st_retained_error",
				status: { code: "complete", label: "Complete" },
				attention: {
					unseen: true,
					completion_token: "tok-err-1",
					human_unread: {
						kind: "error",
						completion_token: "tok-err-1",
					},
				},
			}),
			expectedState: "error",
			expectIconClass: "text-danger",
		},
		{
			id: "st_archived",
			row: makeSessionRow({
				session_id: "st_archived",
				status: { code: "recent", label: "Recent" },
				archived: true,
			}),
			expectedState: "archived",
		},
		{
			id: "st_queued_ask_idle",
			row: makeSessionRow({
				session_id: "st_queued_ask_idle",
				status: { code: "answer", label: "Answer needed" },
				live_state: "idle",
				asks_open: 2,
			}),
			expectedState: "idle",
		},
		{
			id: "st_queued_ask_busy",
			row: makeSessionRow({
				session_id: "st_queued_ask_busy",
				status: { code: "answer", label: "Answer needed" },
				live_state: "busy",
				asks_open: 1,
			}),
			expectedState: "running",
			expectSpinner: true,
		},
		{
			id: "st_idle",
			row: makeSessionRow({
				session_id: "st_idle",
				status: { code: "recent", label: "Recent" },
			}),
			expectedState: "idle",
		},
	];
	seedSessions(cases.map((c) => c.row));

	// Reviewer minor #2: empty/whitespace wire status.label never produces an
	// empty badge or leaks raw untranslated status.code strings.
	for (const code of ["approval", "answer", "wedged"]) {
		const emptyLabelStatus = resolveSessionMentionStatus(
			makeSessionRow({
				session_id: `empty_${code}`,
				status: { code, label: "   " },
			}),
			0,
		);
		assert.equal(emptyLabelStatus.badgeLabel, "Needs attention");
		assert.notEqual(emptyLabelStatus.badgeLabel, code);
	}
	assert.equal(
		resolveSessionMentionStatus(
			makeSessionRow({
				session_id: "empty_busy",
				status: { code: "busy", label: "" },
			}),
			0,
		).badgeLabel,
		"Working",
	);
	assert.equal(
		resolveSessionMentionStatus(
			makeSessionRow({
				session_id: "empty_error",
				status: { code: "error", label: "" },
			}),
			0,
		).badgeLabel,
		"Stopped with an error",
	);

	for (const c of cases) {
		const el = renderInto(
			React.createElement(SessionMentionPill, {
				sessionId: c.id,
				fallbackLabel: "Fallback",
			}),
		);
		const pill = el.querySelector("a[data-lo-session-pill]");
		assert.ok(pill, c.id);
		assert.equal(
			pill.getAttribute("data-session-state"),
			c.expectedState,
			c.id,
		);
		if (c.expectSpinner) {
			assert.ok(
				pill.querySelector("svg.motion-safe\\:animate-spin"),
				`${c.id} must spin`,
			);
		}
		if (c.expectIconClass) {
			const svg = pill.querySelector("svg");
			assert.ok(
				svg?.getAttribute("class")?.includes(c.expectIconClass),
				`${c.id} icon must wear ${c.expectIconClass}`,
			);
		}
		if (c.expectUnreadDot) {
			assert.ok(
				pill.querySelector("[data-unread-dot]"),
				`${c.id} must render unread accent dot`,
			);
		}
	}

	// Unresolved session (absent from store) falls back cleanly to markdown label or short ID
	const missingWithLabel = renderInto(
		React.createElement(SessionMentionPill, {
			sessionId: "abcdef987654",
			fallbackLabel: "Older Archived Thread",
		}),
	);
	const pill1 = missingWithLabel.querySelector("a[data-lo-session-pill]");
	assert.equal(pill1.getAttribute("data-session-state"), "unresolved");
	assert.equal(
		pill1.querySelector("span.truncate")?.textContent,
		"Older Archived Thread",
	);

	const missingNoLabel = renderInto(
		React.createElement(SessionMentionPill, {
			sessionId: "abcdef987654",
		}),
	);
	assert.equal(
		missingNoLabel.querySelector("span.truncate")?.textContent,
		"abcdef98",
	);
});

test("click navigation honors selectionTouches drag-select guard", () => {
	seedSessions([makeSessionRow({ session_id: "sess_click" })]);
	const navigated = [];
	const container = renderInto(
		React.createElement(SessionMentionPill, {
			sessionId: "sess_click",
			onNavigate: (id) => navigated.push(id),
		}),
	);
	const pill = container.querySelector("a[data-lo-session-pill]");

	// Simulate an active text selection intersecting the pill
	const origGetSelection = window.getSelection;
	window.getSelection = () => ({
		rangeCount: 1,
		isCollapsed: false,
		getRangeAt: () => ({
			intersectsNode: (node) => node === pill,
		}),
	});
	try {
		const dragClick = new window.MouseEvent("click", {
			bubbles: true,
			cancelable: true,
		});
		act(() => {
			pill.dispatchEvent(dragClick);
		});
		assert.equal(dragClick.defaultPrevented, true);
		assert.deepEqual(
			navigated,
			[],
			"click during text selection must not navigate",
		);
	} finally {
		window.getSelection = origGetSelection;
	}

	// Plain click without selection navigates
	const plainClick = new window.MouseEvent("click", {
		bubbles: true,
		cancelable: true,
	});
	act(() => {
		pill.dispatchEvent(plainClick);
	});
	assert.equal(plainClick.defaultPrevented, true);
	assert.deepEqual(navigated, ["sess_click"]);
});

/* ---- 5. Lazy HoverCard, Details, Copy ID, Keyboard, Scroll & Coordination */

test("SessionMentionPill lazily mounts hover card details, shortens home cwd, copies session ID, and renders fallback card when unresolved", async () => {
	// Closed pill mounts NO floating hover card in DOM
	const row = makeSessionRow({
		session_id: "sess_rich99",
		title: "Investigate prod latency spike across EU clusters",
		status: { code: "approval", label: "Approval needed" },
		binding: { team: "platform", agent: "sre-bot" },
		cwd: "/Users/tester/code/local-operator",
		updated_at: Math.floor(Date.now() / 1000) - 300,
		locality: "remote",
		owner_device_name: "Mac Studio",
		archived: true,
		temporary: { marked_at: Math.floor(Date.now() / 1000) - 60 },
		preview: "Captured trace breakdown for the checkout endpoint.",
	});
	seedSessions([row]);

	const closed = renderInto(
		React.createElement(SessionMentionPill, {
			sessionId: "sess_rich99",
			open: false,
		}),
	);
	assert.equal(document.querySelector("[data-lo-floating]"), null);
	assert.ok(closed.querySelector("a[data-lo-session-pill]"));

	// Stub clipboard (on both globalThis and window) & home directory
	const copiedTexts = [];
	const fakeClipboard = {
		writeText: async (text) => {
			copiedTexts.push(text);
		},
	};
	const origGlobalNavigator = Object.getOwnPropertyDescriptor(
		globalThis,
		"navigator",
	);
	const origWindowNavigator = Object.getOwnPropertyDescriptor(
		window,
		"navigator",
	);
	Object.defineProperty(globalThis, "navigator", {
		configurable: true,
		value: { clipboard: fakeClipboard },
	});
	Object.defineProperty(window, "navigator", {
		configurable: true,
		value: { clipboard: fakeClipboard },
	});
	const origApi = window.api;
	window.api = {
		getHomeDirectory: async () => "/Users/tester",
	};

	try {
		// Reviewer minor #1: temporary badge fails closed when temporaryChats is false.
		act(() => {
			useCanonicalSessionsStore.setState({ temporaryChats: false });
		});
		renderInto(
			React.createElement(SessionMentionPill, {
				sessionId: "sess_rich99",
				open: true,
			}),
		);
		const gatedCard = document.querySelector("[data-lo-floating]");
		assert.ok(gatedCard);
		assert.equal(
			gatedCard.textContent?.includes("Temporary"),
			false,
			"Temporary badge must stay hidden when temporaryChats capability is off",
		);
		await unmountAll();
		seedSessions([row]);
		act(() => {
			useCanonicalSessionsStore.setState({ temporaryChats: true });
		});

		renderInto(
			React.createElement(SessionMentionPill, {
				sessionId: "sess_rich99",
				open: true,
			}),
		);
		await act(async () => {
			await new Promise((r) => setTimeout(r, 10));
		});

		const card = document.querySelector("[data-lo-floating]");
		assert.ok(card, "open HoverCard must mount floating card");
		// D1: two-tier header — utility row (glyph + unified badges + Copy ID) is
		// separate from the full-width title paragraph so wide badges never crush
		// the title.
		const headerUtilityRow = card.firstElementChild;
		const titleEl = card.querySelector("p");
		assert.ok(headerUtilityRow && titleEl);
		assert.equal(
			headerUtilityRow.contains(titleEl),
			false,
			"title must render on its own full-width row below badges",
		);
		assert.ok(titleEl.className.includes("break-words"));
		assert.ok(headerUtilityRow.textContent?.includes("Approval needed"));
		assert.ok(headerUtilityRow.textContent?.includes("Archived"));
		assert.ok(headerUtilityRow.textContent?.includes("Temporary"));

		const cardText = card.textContent ?? "";
		assert.ok(cardText.includes(row.title));
		assert.ok(cardText.includes("Approval needed"));
		assert.ok(cardText.includes("platform"));
		assert.ok(cardText.includes("sre-bot"));
		assert.ok(
			cardText.includes("~/code/local-operator"),
			`Expected home-shortened folder, got: ${cardText}`,
		);
		assert.ok(cardText.includes("Mac Studio"));
		assert.ok(cardText.includes("Archived"));
		assert.ok(cardText.includes("Temporary"));
		assert.ok(cardText.includes("sess_rich99"));
		assert.ok(cardText.includes(row.preview));

		const copyBtn = card.querySelector('button[aria-label="Copy session ID"]');
		assert.ok(copyBtn, "hover card must expose Copy session ID button");
		await act(async () => {
			copyBtn.dispatchEvent(
				new window.MouseEvent("click", { bubbles: true, cancelable: true }),
			);
			await Promise.resolve();
		});
		assert.deepEqual(copiedTexts, ["sess_rich99"]);
		assert.ok(card.querySelector('button[aria-label="Copied"]'));
	} finally {
		window.api = origApi;
		if (origGlobalNavigator) {
			Object.defineProperty(globalThis, "navigator", origGlobalNavigator);
		} else {
			Reflect.deleteProperty(globalThis, "navigator");
		}
		if (origWindowNavigator) {
			Object.defineProperty(window, "navigator", origWindowNavigator);
		} else {
			Reflect.deleteProperty(window, "navigator");
		}
	}

	// Unresolved fallback hover card
	await unmountAll();
	renderInto(
		React.createElement(SessionMentionPill, {
			sessionId: "sess_missing_42",
			fallbackLabel: "Old Planning Chat",
			open: true,
		}),
	);
	const fallbackCard = document.querySelector("[data-lo-floating]");
	assert.ok(fallbackCard);
	const fallbackText = fallbackCard.textContent ?? "";
	assert.ok(fallbackText.includes("Old Planning Chat"));
	assert.ok(fallbackText.includes("Session"));
	assert.ok(fallbackText.includes("sess_missing_42"));
	assert.ok(fallbackText.includes("Click to open session"));
	assert.ok(fallbackCard.querySelector('button[aria-label="Copy session ID"]'));
});

test("keyboard navigation (ArrowDown -> Copy, Escape -> trigger) and capture-phase scroll dismiss work", async () => {
	seedSessions([makeSessionRow({ session_id: "sess_kb1" })]);
	const container = renderInto(
		React.createElement(SessionMentionPill, {
			sessionId: "sess_kb1",
		}),
	);
	const trigger = container.querySelector("a[data-lo-session-pill]");
	assert.ok(trigger);

	// Focus opens the hover card via Radix HoverCardTrigger
	act(() => {
		trigger.focus();
	});
	await act(async () => {
		await new Promise((r) => setTimeout(r, 300));
	});
	const card = document.querySelector("[data-lo-floating]");
	assert.ok(card, "focusing pill opens hover card");

	// ArrowDown moves focus to the Copy session ID button
	act(() => {
		trigger.dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key: "ArrowDown",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	const copyBtn = card.querySelector('button[aria-label="Copy session ID"]');
	assert.equal(document.activeElement, copyBtn);

	// D2: Escape dispatched on the focused Copy button hits Radix's
	// ownerDocument capture listener (`onEscapeKeyDown`), closes the card, and
	// returns focus cleanly to the trigger pill without dropping to document.body
	// or immediately re-opening.
	act(() => {
		copyBtn.dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	assert.equal(document.querySelector("[data-lo-floating]"), null);
	assert.equal(document.activeElement, trigger);
	await act(async () => {
		await new Promise((r) => setTimeout(r, 300));
	});
	assert.equal(
		document.querySelector("[data-lo-floating]"),
		null,
		"refocusing trigger on Escape must not immediately re-open card",
	);

	// Re-open, press Escape while focus is already on trigger, and verify next
	// blur -> focus still opens the card (no stale suppression flag).
	act(() => {
		trigger.blur();
		trigger.focus();
	});
	await act(async () => {
		await new Promise((r) => setTimeout(r, 300));
	});
	assert.ok(document.querySelector("[data-lo-floating]"));
	act(() => {
		trigger.dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	assert.equal(document.querySelector("[data-lo-floating]"), null);
	assert.equal(document.activeElement, trigger);

	// Re-open, then verify capture-phase scroll dismisses it
	act(() => {
		trigger.blur();
		trigger.focus();
	});
	await act(async () => {
		await new Promise((r) => setTimeout(r, 300));
	});
	assert.ok(document.querySelector("[data-lo-floating]"));
	act(() => {
		document.body.dispatchEvent(new window.Event("scroll"));
	});
	assert.equal(
		document.querySelector("[data-lo-floating]"),
		null,
		"capture-phase scroll must dismiss open hover card",
	);

	// Wave 2 regression: when an external control (such as the composer textarea)
	// owns focus and the user pointer-hovers a pill, pressing Escape closes the
	// hover card WITHOUT yanking focus out of the textarea onto the pill.
	const composer = document.createElement("textarea");
	composer.id = "composer-input";
	document.body.appendChild(composer);
	act(() => {
		composer.focus();
	});
	assert.equal(document.activeElement, composer);
	// React synthesizes `onPointerEnter` from bubbling `pointerover` events.
	act(() => {
		trigger.dispatchEvent(
			new window.MouseEvent("pointerover", {
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	await act(async () => {
		await new Promise((r) => setTimeout(r, 300));
	});
	assert.ok(
		document.querySelector("[data-lo-floating]"),
		"pointerenter on pill opens hover card while external textarea stays focused",
	);
	assert.equal(document.activeElement, composer);
	act(() => {
		composer.dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	assert.equal(
		document.querySelector("[data-lo-floating]"),
		null,
		"Escape closes hovered card while external control is focused",
	);
	assert.equal(
		document.activeElement,
		composer,
		"Escape must leave focus on the external composer textarea rather than stealing focus to the pill",
	);
	composer.remove();
});

test("opening a SessionMentionPill closes an open CodeRequestPill and vice versa", async () => {
	seedSessions([
		makeSessionRow({ session_id: "sess_coord1", title: "Coordinated session" }),
	]);
	const prHref = "https://github.com/damianvtran/local-operator-ui/pull/2176";
	const parsedPr = parseCodeRequestUrl(prHref);
	assert.ok(parsedPr);

	const container = renderInto(
		React.createElement(
			"div",
			null,
			React.createElement(SessionMentionPill, { sessionId: "sess_coord1" }),
			React.createElement(CodeRequestPill, {
				href: prHref,
				parsed: parsedPr,
				row: null,
			}),
		),
	);

	const sessionTrigger = container.querySelector("a[data-lo-session-pill]");
	const prTrigger = container.querySelector("a[data-lo-code-request-pill]");
	assert.ok(sessionTrigger);
	assert.ok(prTrigger);

	// Open session pill first
	act(() => {
		sessionTrigger.focus();
	});
	await act(async () => {
		await new Promise((r) => setTimeout(r, 300));
	});
	let openCards = document.querySelectorAll("[data-lo-floating]");
	assert.equal(openCards.length, 1);
	assert.ok(openCards[0].textContent?.includes("Coordinated session"));

	// Focusing the PR pill closes the session pill hover card immediately
	act(() => {
		prTrigger.focus();
	});
	await act(async () => {
		await new Promise((r) => setTimeout(r, 300));
	});
	openCards = document.querySelectorAll("[data-lo-floating]");
	assert.equal(
		openCards.length,
		1,
		"at most one inline pill hover card may be open at a time",
	);
	assert.ok(openCards[0].textContent?.includes("#2176"));

	// Focusing the session pill again closes the PR pill hover card immediately
	act(() => {
		sessionTrigger.focus();
	});
	await act(async () => {
		await new Promise((r) => setTimeout(r, 300));
	});
	openCards = document.querySelectorAll("[data-lo-floating]");
	assert.equal(openCards.length, 1);
	assert.ok(openCards[0].textContent?.includes("Coordinated session"));
});
