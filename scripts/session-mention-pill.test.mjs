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
import { fastTestBundlePlugins } from "./test-bundle-plugins.mjs";

const ROOT = resolve(import.meta.dirname, "..");

const bootstrap = new JSDOM("<!doctype html>", { url: "http://localhost/" });
/*
 * Answer top-layer pseudo-classes directly (same workaround as
 * `checkpoint-rail.test.mjs` and `user-attachments-render.test.mjs`):
 * @floating-ui probes `:modal`/`:fullscreen`/`:popover-open` on every
 * HoverCard open, and jsdom 26.1.0 + nwsapi 2.2.27 recurses until stack
 * overflow (~10s/open, tripping THREAD_POLL_MS=8s mid-test).
 */
const TOP_LAYER_QUERIES = new Set([":modal", ":fullscreen", ":popover-open"]);
const nativeElementMatches = bootstrap.window.Element.prototype.matches;
bootstrap.window.Element.prototype.matches = function matches(selector) {
	if (TOP_LAYER_QUERIES.has(selector)) return false;
	return nativeElementMatches.call(this, selector);
};
/*
 * Virtualise Radix HoverCard's `window.setTimeout` debounce timers (>= 50 ms,
 * e.g. openDelay=250 / closeDelay=180) without touching Node's global
 * `setTimeout` used by React's `act()` or sub-50 ms layout/RAF callbacks.
 * That keeps exact numeric delay semantics while eliminating ~13 s of wall
 * sleeps across 47 hover open/close checks.
 */
const nativeWindowSetTimeout = bootstrap.window.setTimeout.bind(
	bootstrap.window,
);
const nativeWindowClearTimeout = bootstrap.window.clearTimeout.bind(
	bootstrap.window,
);
let hoverClockNow = 0;
let hoverTimerSeq = 1_000_000;
const hoverTimers = new Map();
bootstrap.window.setTimeout = (fn, delay = 0, ...args) => {
	const ms = Number(delay) || 0;
	if (ms < 50 || typeof fn !== "function") {
		return nativeWindowSetTimeout(fn, delay, ...args);
	}
	const id = ++hoverTimerSeq;
	hoverTimers.set(id, { fn, args, dueAt: hoverClockNow + ms });
	return id;
};
bootstrap.window.clearTimeout = (id) => {
	if (hoverTimers.delete(id)) return;
	nativeWindowClearTimeout(id);
};
const advanceHoverTimers = async (ms) => {
	const target = hoverClockNow + ms;
	while (true) {
		let nextId = null;
		let nextEntry = null;
		for (const [id, entry] of hoverTimers) {
			if (
				entry.dueAt <= target &&
				(nextEntry === null || entry.dueAt < nextEntry.dueAt)
			) {
				nextId = id;
				nextEntry = entry;
			}
		}
		if (nextEntry === null) break;
		hoverTimers.delete(nextId);
		hoverClockNow = nextEntry.dueAt;
		nextEntry.fn(...nextEntry.args);
	}
	hoverClockNow = target;
	await new Promise((resolveTick) => setTimeout(resolveTick, 0));
};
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
// so externalized packages resolve from `node_modules` and share this process's React copy.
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
			'export { MemoryRouter, useLocation } from "react-router-dom";',
			'export { radientUserKeys, beginRadientAuthoritySignOut } from "@shared/hooks/radient-account-authority";',
			'export { desktopKeys } from "@shared/api/local-operator/desktop-hooks";',
			'export { teamBridgeKeys } from "@features/team-bridge/team-bridge-keys";',
			'export { ProjectUpdates } from "@features/projects/components/project-updates";',
			'export { ProjectDetailScreen } from "@features/projects/components/project-detail";',
			'export { projectKeys } from "@features/projects/hooks/use-projects-queries";',
			'export { NotificationDetail } from "@features/notifications/components/notification-detail";',
			'export { bridgeRootSummary } from "@features/team-bridge/use-bridge-mention";',
			'export { ownerAuditMessageAdmittedForPreview } from "@features/team-bridge/team-bridge-owner-audit-model";',
			'export { teamBridgeAuditOpenPath } from "@features/team-bridge/team-bridge-deep-link";',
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
	packages: "external",
	jsx: "automatic",
	mainFields: ["module", "main"],
	conditions: ["import", "module", "default"],
	define: { "import.meta.env": "__viteEnv" },
	banner: {
		js: 'const __viteEnv = { VITE_LOCAL_OPERATOR_API_URL: "http://127.0.0.1:45998" };',
	},
	write: false,
	plugins: fastTestBundlePlugins(),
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
	hoverTimers.clear();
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
	{
		paged = false,
		hold = null,
		nextPage,
		messageLookupCapability = 0,
		content: customContent,
		onRequest,
	} = {},
) {
	const {
		QueryClient,
		QueryClientProvider,
		MemoryRouter,
		useLocation,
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
			...(messageLookupCapability
				? { team_bridge_message_lookup: messageLookupCapability }
				: {}),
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
				if (onRequest) {
					const custom = await onRequest(req, { msg, wire });
					if (custom) {
						if (wire.hold) await wire.hold;
						return custom;
					}
				}
				if (wire.denied)
					return { status: 403, body: { detail: "Not a member" } };
				if (req.op === "team_bridge.messages.get") {
					const selected =
						req.message_id === msg.id
							? msg
							: wire.replies.find((reply) => reply.id === req.message_id);
					if (!selected)
						return {
							status: 404,
							body: {
								detail: { code: "message_not_found", message: "Not found" },
							},
						};
					const result = structuredClone({ root: msg, message: selected });
					if (wire.hold) await wire.hold;
					return { status: 200, body: { result } };
				}
				const result = structuredClone({ root: msg, replies: wire.replies });
				if (wire.hold) await wire.hold;
				return { status: 200, body: { result } };
			},
		},
	};
	let latestLocation = null;
	function LocationTracker() {
		latestLocation = useLocation();
		return null;
	}
	const content =
		customContent ??
		`[**Checkout**](bridge://${id}/${root}) [reply](bridge://${id}/${root}/bcmsg_a) [foreign](bridge://bcv_00000000/${root}) [wrong org](bridge://bcv_11111111/${root})`;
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
				React.createElement(LocationTracker),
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
		location: () => latestLocation,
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
			await advanceHoverTimers(300);
		});
		await settle();
		assert.ok(document.querySelector("[data-lo-floating]"));
		both(denied ? undefined : "resolved");
		act(() => pills()[0].blur());
		await act(async () => {
			await advanceHoverTimers(200);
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
		await advanceHoverTimers(300);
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
		await advanceHoverTimers(200);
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

test("O(1) message lookup resolves 2-segment reply links (member alert + human thread), previews reply excerpt, and navigates to true root", async (t) => {
	const id = "bcv_1234abcd";
	const alertRootId = "bcmsg_alert";
	const alertReplyId = "bcmsg_540a";
	const humanRootId = "bcmsg_humanroot";
	const humanReplyId = "bcmsg_humanreply";
	const humanRoot = {
		id: humanRootId,
		conversation_id: id,
		seq: 10,
		body: "Thread root body",
		sender: {
			account_id: "acct_lead",
			kind: "human",
			display_label: "Damian",
		},
		origin: "human",
		created_at: "2026-12-16T20:40:00Z",
		reply_count: 4,
	};
	const humanReply = {
		id: humanReplyId,
		conversation_id: id,
		seq: 11,
		thread_root_id: humanRootId,
		body: "Deployed patch to staging cluster.",
		sender: {
			account_id: "acct_mira",
			kind: "human",
			display_label: "Mira",
		},
		origin: "human",
		created_at: "2026-12-16T20:41:00Z",
	};
	const alertReply = {
		id: alertReplyId,
		conversation_id: id,
		seq: 549,
		thread_root_id: alertRootId,
		body: "Root cause isolated to pool exhaustion.",
		sender: {
			account_id: "acct_aida",
			kind: "agent",
			display_label: "Aida",
		},
		origin: "agent",
		created_at: "2026-12-16T20:42:00Z",
	};
	const { tenant, calls, client, pills, settle, location } =
		await mountBridgeMentions(t, {
			messageLookupCapability: 1,
			content: `[seq 549](bridge://${id}/${alertReplyId}) [staging note](bridge://${id}/${humanReplyId})`,
			onRequest: (req, { msg }) => {
				if (req.op !== "team_bridge.messages.get") return null;
				if (req.message_id === alertReplyId) {
					return {
						status: 200,
						body: {
							result: structuredClone({ root: msg, message: alertReply }),
						},
					};
				}
				if (req.message_id === humanReplyId) {
					return {
						status: 200,
						body: {
							result: structuredClone({
								root: humanRoot,
								message: humanReply,
							}),
						},
					};
				}
				return null;
			},
		});
	assert.equal(
		calls.filter((c) => c.op === "team_bridge.messages.replies").length,
		0,
		"O(1) lookup capability bypasses /replies",
	);
	assert.equal(
		calls.filter((c) => c.op === "team_bridge.messages.get").length,
		2,
	);
	// Alert 2-segment reply chip carries the root's live alert status and resolves its click target to the true root + reply.
	assert.equal(pills()[0].dataset.alertStatus, "firing");
	const expectedAlertHref = `#/team-bridge?tenant=${tenant}&conversation=${id}&thread=${alertRootId}&message=${alertReplyId}`;
	assert.equal(pills()[0].getAttribute("href"), expectedAlertHref);
	const expectedHumanHref = `#/team-bridge?tenant=${tenant}&conversation=${id}&thread=${humanRootId}&message=${humanReplyId}`;
	assert.equal(pills()[1].getAttribute("href"), expectedHumanHref);

	// Hovering 2-segment alert reply renders sender + reply excerpt + live alert status, never error copy.
	act(() => pills()[0].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await settle();
	const card0 = document.querySelector("[data-lo-floating]");
	assert.ok(card0, "hover card opens for 2-segment reply chip");
	assert.ok(card0.textContent.includes(alertReply.body));
	assert.ok(card0.textContent.includes("Aida"));
	assert.ok(card0.textContent.includes("Elevated latency"));
	assert.ok(!card0.textContent.includes("Messages could not be loaded."));
	act(() => pills()[0].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});

	// Hovering non-alert 2-segment human reply shows reply excerpt + sender + reply count and Reply icon.
	assert.ok(
		pills()[1].querySelector("svg.lucide-reply"),
		"2-segment human reply pill uses Reply icon once resolved",
	);
	act(() => pills()[1].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await settle();
	const card1 = document.querySelector("[data-lo-floating]");
	assert.ok(card1?.textContent.includes(humanReply.body));
	assert.ok(card1?.textContent.includes("Mira"));
	act(() => pills()[1].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});

	// Clicking 2-segment reply chip navigates to true root thread + reply message!
	await act(async () => {
		pills()[0].dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
	});
	assert.equal(
		`${location().pathname}${location().search}`,
		`/team-bridge?tenant=${tenant}&conversation=${id}&thread=${alertRootId}&message=${alertReplyId}`,
	);

	// Message bodies and excerpts never enter React Query cache.
	const cached = JSON.stringify(
		client.getQueriesData({ queryKey: uiMod.teamBridgeKeys.all }),
	);
	assert.ok(!cached.includes(alertReply.body));
	assert.ok(!cached.includes(humanReply.body));
});

test("O(1) lookup resolves 3-segment deep-thread reply in 1 call, keeps duplicate-pill status synced, and rejects root mismatch", async (t) => {
	const id = "bcv_1234abcd";
	const root = "bcmsg_alert";
	const deepReplyId = "bcmsg_deep549";
	const mismatchReplyId = "bcmsg_wrongroot";
	const deepReply = {
		id: deepReplyId,
		conversation_id: id,
		seq: 549,
		thread_root_id: root,
		body: "Reply #549 resolved via single O(1) lookup.",
		sender: { account_id: "acct_mira", kind: "human", display_label: "Mira" },
		origin: "human",
		created_at: "2026-12-16T21:00:00Z",
	};
	let returnMismatchedRoot = false;
	const { msg, calls, pills, settle } = await mountBridgeMentions(t, {
		messageLookupCapability: 1,
		content: `[Alert A](bridge://${id}/${root}) [Alert B](bridge://${id}/${root}) [seq 549](bridge://${id}/${root}/${deepReplyId}) [bad link](bridge://${id}/${root}/${mismatchReplyId})`,
		onRequest: (req, { msg: rootMsg, wire: liveWire }) => {
			if (req.op !== "team_bridge.messages.get") return null;
			if (liveWire.denied)
				return { status: 403, body: { detail: "Not a member" } };
			if (req.message_id === root) {
				return {
					status: 200,
					body: {
						result: structuredClone({ root: rootMsg, message: rootMsg }),
					},
				};
			}
			if (req.message_id === deepReplyId) {
				return {
					status: 200,
					body: {
						result: structuredClone({ root: rootMsg, message: deepReply }),
					},
				};
			}
			if (req.message_id === mismatchReplyId && returnMismatchedRoot) {
				return {
					status: 200,
					body: {
						result: structuredClone({
							root: { ...rootMsg, id: "bcmsg_foreignroot" },
							message: {
								...deepReply,
								id: mismatchReplyId,
								thread_root_id: "bcmsg_foreignroot",
								body: "FOREIGN THREAD SECRET",
							},
						}),
					},
				};
			}
			return null;
		},
	});
	// All 4 pills share ONE root scope -> ONE initial lookup call!
	assert.equal(calls.length, 1);
	assert.equal(calls[0].op, "team_bridge.messages.get");
	assert.equal(calls[0].message_id, root);
	const rootHrefBefore = pills()[0].getAttribute("href");
	assert.ok(rootHrefBefore?.endsWith(`thread=${root}&message=${root}`));
	assert.deepEqual(
		pills()
			.slice(0, 3)
			.map((p) => p.dataset.alertStatus),
		["firing", "firing", "firing"],
	);

	// Hovering 3-segment deep reply fetches ONLY deepReplyId (1 O(1) call), syncs status across all sibling pills, and keeps root pill href unchanged!
	msg.alert_meta.status = "resolved";
	act(() => pills()[2].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await settle();
	assert.equal(calls.length, 2);
	assert.equal(calls[1].op, "team_bridge.messages.get");
	assert.equal(calls[1].message_id, deepReplyId);
	const card = document.querySelector("[data-lo-floating]");
	assert.ok(card?.textContent.includes(deepReply.body));
	assert.ok(card?.textContent.includes("Mira"));
	assert.deepEqual(
		pills()
			.slice(0, 3)
			.map((p) => p.dataset.alertStatus),
		["resolved", "resolved", "resolved"],
	);
	assert.equal(
		pills()[0].getAttribute("href"),
		rootHrefBefore,
		"hovering a 3-segment reply pill must never rewrite a sibling root pill's href",
	);
	act(() => pills()[2].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});
	// Blur keeps resolved status and triggers zero extra calls!
	assert.equal(calls.length, 2);
	assert.deepEqual(
		pills()
			.slice(0, 3)
			.map((p) => p.dataset.alertStatus),
		["resolved", "resolved", "resolved"],
	);

	// Mismatched root.id !== link.rootId on a 3-segment link fails closed, never
	// leaks foreign body, and keeps valid sibling pills' live alert status intact!
	returnMismatchedRoot = true;
	act(() => pills()[3].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await settle();
	const errCard = document.querySelector("[data-lo-floating]");
	assert.ok(errCard?.textContent.includes("Messages could not be loaded."));
	assert.ok(!errCard?.textContent.includes("FOREIGN THREAD SECRET"));
	assert.deepEqual(
		pills()
			.slice(0, 3)
			.map((p) => p.dataset.alertStatus),
		["resolved", "resolved", "resolved"],
		"valid sibling pills keep live alert status while bad 3-segment reply is hovered",
	);
	act(() => pills()[3].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});
	assert.deepEqual(
		pills()
			.slice(0, 3)
			.map((p) => p.dataset.alertStatus),
		["resolved", "resolved", "resolved"],
		"valid sibling pills retain live alert status after blurring bad 3-segment reply",
	);
});

test("Cold-start team_bridge.status refreshes capabilities once, promotes 2-segment reply pills from 404 to O(1) lookup, and never loops", async (t) => {
	const {
		QueryClient,
		QueryClientProvider,
		MemoryRouter,
		useLocation,
		radientUserKeys,
	} = uiMod;
	const account = "acct_cold";
	const tenant = "org_cold";
	const id = "bcv_1234abcd";
	const alertRootId = "bcmsg_alert";
	const alertReplyId = "bcmsg_540a";
	const humanRootId = "bcmsg_humanroot";
	const humanReplyId = "bcmsg_humanreply";
	const auditDmId = "bcv_1f343049e46f4a548e394282628c5511";
	const auditRootId = "bcmsg_3b0a206ea6f64282a271ae792c49b868";
	const auditReplyId = "bcmsg_auditreply1";
	const agentAccount = "acct_agent_aida";
	const alertRoot = {
		id: alertRootId,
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
			status: "resolved",
			title: "Elevated latency",
		},
	};
	const alertReply = {
		id: alertReplyId,
		conversation_id: id,
		seq: 549,
		thread_root_id: alertRootId,
		body: "Cold-start recovered reply body.",
		sender: {
			account_id: "acct_aida",
			kind: "agent",
			display_label: "Aida",
		},
		origin: "agent",
		created_at: "2026-12-16T20:42:00Z",
	};
	const humanRoot = {
		id: humanRootId,
		conversation_id: id,
		seq: 10,
		body: "Thread root body",
		sender: {
			account_id: "acct_lead",
			kind: "human",
			display_label: "Damian",
		},
		origin: "human",
		created_at: "2026-12-16T20:40:00Z",
		reply_count: 2,
	};
	const humanReply = {
		id: humanReplyId,
		conversation_id: id,
		seq: 11,
		thread_root_id: humanRootId,
		body: "Recovered human reply excerpt.",
		sender: {
			account_id: "acct_mira",
			kind: "human",
			display_label: "Mira",
		},
		origin: "human",
		created_at: "2026-12-16T20:41:00Z",
	};
	const auditRoot = {
		id: auditRootId,
		conversation_id: auditDmId,
		seq: 5,
		sender: {
			account_id: "acct_sana_agent",
			kind: "agent",
			display_label: "Aida (Sana)",
		},
		body: "Audit root body",
		origin: "agent",
		created_at: "2026-12-18T10:00:00Z",
		reply_count: 1,
		agent_delivery_status: "admitted",
	};
	const auditReply = {
		id: auditReplyId,
		conversation_id: auditDmId,
		seq: 6,
		thread_root_id: auditRootId,
		sender: {
			account_id: agentAccount,
			kind: "agent",
			display_label: "Aida",
		},
		body: "Recovered Owner Audit reply excerpt.",
		origin: "agent",
		created_at: "2026-12-18T10:01:00Z",
	};
	const origApi = window.api;
	const originalObserver = globalThis.IntersectionObserver;
	t.after(async () => {
		await unmountAll();
		window.api = origApi;
		if (originalObserver) globalThis.IntersectionObserver = originalObserver;
		else Reflect.deleteProperty(globalThis, "IntersectionObserver");
	});

	const mountColdStart = async ({
		hubAdvertisesLookup,
		corePropagatesLookup,
		holdSecondCapabilities = null,
		content,
	}) => {
		const client = new QueryClient({
			defaultOptions: { queries: { gcTime: 0, retry: false } },
		});
		const calls = [];
		const observers = new Set();
		let statusWarmed = false;
		let capabilitiesCalls = 0;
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
		client.setQueryData(radientUserKeys.user(), { account: { id: account } });
		window.api = {
			desktop: {
				request: async (req) => {
					calls.push(req);
					if (req.op === "capabilities") {
						capabilitiesCalls += 1;
						if (capabilitiesCalls === 2 && holdSecondCapabilities) {
							await holdSecondCapabilities;
						}
						return {
							status: 200,
							body: {
								result: {
									desktop_available: true,
									features: {
										team_bridge_conversations: 1,
										team_bridge_threads: 1,
										team_bridge_conversation_owner_guard: 1,
										team_bridge_owner_audit: 1,
										radient: 1,
										...(statusWarmed &&
										hubAdvertisesLookup &&
										corePropagatesLookup
											? { team_bridge_message_lookup: 1 }
											: {}),
									},
								},
							},
						};
					}
					if (req.op === "team_bridge.status") {
						statusWarmed = true;
						return {
							status: 200,
							body: {
								result: {
									capability: 1,
									state: "ready",
									account_id: account,
									tenant_id: tenant,
									surface_state: "C",
									visibility: {
										settings: true,
										inbox: true,
										account_door: true,
										onboarding: false,
									},
									update_required: false,
									local: {
										enabled: true,
										onboarding: "done",
										session: "present",
									},
									status: {
										tenants: [
											{
												tenant_id: tenant,
												tenant_name: "Ops",
												eligible: true,
												endpoint: null,
											},
										],
										features: hubAdvertisesLookup
											? { team_bridge_message_lookup: 1 }
											: {},
									},
									consent: null,
									error: null,
								},
							},
						};
					}
					if (req.op === "team_bridge.conversations.list") {
						return {
							status: 200,
							body: {
								result: {
									conversations: [
										{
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
											latest_seq: 11,
											last_read_seq: 11,
											unread_count: 0,
											muted: false,
											members: [],
										},
									],
									has_more: false,
								},
							},
						};
					}
					if (req.op === "team_bridge.owner_audit.conversations") {
						return {
							status: 200,
							body: {
								result: {
									conversations: [
										{
											id: auditDmId,
											tenant_id: tenant,
											kind: "dm",
											name: null,
											visibility: "private",
											status: "active",
											members: [
												{
													account_id: agentAccount,
													kind: "agent",
													display_label: "Aida",
													role: "member",
													state: "active",
												},
												{
													account_id: "acct_sana_agent",
													kind: "agent",
													display_label: "Aida (Sana)",
													role: "member",
													state: "active",
												},
											],
											member_count: 2,
											agent: {
												account_id: agentAccount,
												display_label: "Aida",
												state: "active",
												joined_seq: 1,
											},
										},
									],
									has_more: false,
								},
							},
						};
					}
					if (
						req.op === "team_bridge.messages.replies" ||
						req.op === "team_bridge.owner_audit.replies"
					) {
						// 2-segment reply IDs are not roots, so /replies fails with 404.
						return {
							status: 404,
							body: {
								detail: {
									code: "message_not_found",
									message: "Not a thread root",
								},
							},
						};
					}
					if (req.op === "team_bridge.messages.get") {
						if (req.message_id === alertReplyId) {
							return {
								status: 200,
								body: {
									result: structuredClone({
										root: alertRoot,
										message: alertReply,
									}),
								},
							};
						}
						if (req.message_id === humanReplyId) {
							return {
								status: 200,
								body: {
									result: structuredClone({
										root: humanRoot,
										message: humanReply,
									}),
								},
							};
						}
					}
					if (
						req.op === "team_bridge.owner_audit.message" &&
						req.message_id === auditReplyId
					) {
						return {
							status: 200,
							body: {
								result: structuredClone({
									root: auditRoot,
									message: auditReply,
								}),
							},
						};
					}
					return { status: 404, body: { detail: "Not found" } };
				},
			},
		};
		let latestLocation = null;
		function LocationTracker() {
			latestLocation = useLocation();
			return null;
		}
		const node = renderInto(
			React.createElement(
				QueryClientProvider,
				{ client },
				React.createElement(
					MemoryRouter,
					{ future: { v7_startTransition: true, v7_relativeSplatPath: true } },
					React.createElement(LocationTracker),
					React.createElement(MarkdownRenderer, {
						content,
						bridgeMentions: true,
					}),
				),
			),
		);
		const settle = () =>
			act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		await act(async () => {
			for (const o of observers) o.callback([{ isIntersecting: true }]);
		});
		for (let i = 0; i < 6; i += 1) await settle();
		return {
			client,
			calls,
			pills: () => Array.from(node.querySelectorAll("[data-lo-bridge-pill]")),
			settle,
			location: () => latestLocation,
			capabilitiesCount: () => capabilitiesCalls,
		};
	};

	// 1. Real cold start: initial capabilities lacks team_bridge_message_lookup,
	//    2-segment reply pills initially 404 on /replies, then status-triggered
	//    capabilities refresh promotes them automatically to O(1) lookup!
	const secondCapsGate = Promise.withResolvers();
	t.after(() => secondCapsGate.resolve());
	const cold = await mountColdStart({
		hubAdvertisesLookup: true,
		corePropagatesLookup: true,
		holdSecondCapabilities: secondCapsGate.promise,
		content: `[seq 549](bridge://${id}/${alertReplyId}) [human reply](bridge://${id}/${humanReplyId}) [audit reply](bridge://${auditDmId}/${auditReplyId})`,
	});
	// Before the invalidated capabilities refresh returns, cold /replies ran and
	// 404'd on all three 2-segment reply links, leaving them without resolved
	// root/status/Reply icon.
	assert.equal(
		cold.capabilitiesCount(),
		2,
		"ready status with unreflected hub features immediately triggers one capabilities refresh",
	);
	assert.ok(
		cold.calls.some(
			(c) =>
				c.op === "team_bridge.messages.replies" &&
				c.message_id === alertReplyId,
		),
		"cold-start member 2-segment reply hit /replies before capabilities promoted",
	);
	assert.ok(
		cold.calls.some(
			(c) =>
				c.op === "team_bridge.owner_audit.replies" &&
				c.message_id === auditReplyId,
		),
		"cold-start Owner Audit 2-segment reply hit owner_audit.replies before capabilities promoted",
	);
	assert.equal(cold.pills().length, 3);
	assert.equal(cold.pills()[0].dataset.alertStatus, undefined);
	assert.equal(cold.pills()[1].querySelector("svg.lucide-reply"), null);
	assert.equal(cold.pills()[2].querySelector("svg.lucide-reply"), null);

	// Releasing the capabilities refresh promotes messageLookupCapable false -> true
	// and recovers all three 2-segment reply pills automatically!
	await act(async () => secondCapsGate.resolve());
	for (let i = 0; i < 6; i += 1) await cold.settle();

	assert.equal(
		cold.capabilitiesCount(),
		2,
		"capabilities settled after exactly one refresh with zero loops",
	);
	assert.equal(cold.pills()[0].dataset.alertStatus, "resolved");
	assert.equal(
		cold.pills()[0].getAttribute("href"),
		`#/team-bridge?tenant=${tenant}&conversation=${id}&thread=${alertRootId}&message=${alertReplyId}`,
	);
	assert.ok(
		cold.pills()[1].querySelector("svg.lucide-reply"),
		"member 2-segment human reply recovers Reply icon after capabilities promotion",
	);
	assert.equal(
		cold.pills()[1].getAttribute("href"),
		`#/team-bridge?tenant=${tenant}&conversation=${id}&thread=${humanRootId}&message=${humanReplyId}`,
	);
	assert.ok(
		cold.pills()[2].querySelector("svg.lucide-reply"),
		"Owner Audit 2-segment reply recovers Reply icon after capabilities promotion",
	);
	assert.equal(
		cold.pills()[2].getAttribute("href"),
		`#${uiMod.teamBridgeAuditOpenPath({
			tenantId: tenant,
			conversationId: auditDmId,
			threadId: auditRootId,
			messageId: auditReplyId,
		})}`,
	);

	// Hover preview works cleanly after recovery (zero error copy).
	act(() => cold.pills()[0].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await cold.settle();
	const recoveredCard = document.querySelector("[data-lo-floating]");
	assert.ok(recoveredCard?.textContent.includes(alertReply.body));
	assert.ok(recoveredCard?.textContent.includes("Aida"));
	assert.ok(
		!recoveredCard?.textContent.includes("Messages could not be loaded."),
	);
	act(() => cold.pills()[0].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});

	// Click navigates to the resolved true root thread + reply message.
	await act(async () => {
		cold
			.pills()[0]
			.dispatchEvent(
				new window.MouseEvent("click", { bubbles: true, cancelable: true }),
			);
	});
	assert.equal(
		`${cold.location().pathname}${cold.location().search}`,
		`/team-bridge?tenant=${tenant}&conversation=${id}&thread=${alertRootId}&message=${alertReplyId}`,
	);
	await unmountAll();
	cold.client.clear();

	// 2. Older hub genuinely omitting team_bridge_message_lookup: zero extra capabilities refetches!
	const oldHub = await mountColdStart({
		hubAdvertisesLookup: false,
		corePropagatesLookup: true,
		content: `[seq 549](bridge://${id}/${alertReplyId})`,
	});
	for (let i = 0; i < 4; i += 1) await oldHub.settle();
	assert.equal(
		oldHub.capabilitiesCount(),
		1,
		"older hub lacking team_bridge_message_lookup triggers zero extra capabilities reads",
	);
	await unmountAll();
	oldHub.client.clear();

	// 3. Older core failing to propagate hub's team_bridge_message_lookup:
	//    at most one guarded capabilities refresh per status read, never a loop!
	const oldCore = await mountColdStart({
		hubAdvertisesLookup: true,
		corePropagatesLookup: false,
		content: `[seq 549](bridge://${id}/${alertReplyId})`,
	});
	for (let i = 0; i < 6; i += 1) await oldCore.settle();
	assert.equal(
		oldCore.capabilitiesCount(),
		2,
		"older core triggers exactly one guarded capabilities refresh and never loops",
	);
	await unmountAll();
	oldCore.client.clear();
});

test("3-segment reply 404 and root mismatch isolate error to hovered card while preserving sibling alert status, polling, and 403 revocation", async (t) => {
	const id = "bcv_1234abcd";
	const root = "bcmsg_alert";
	const missingReplyId = "bcmsg_deleted404";
	const mismatchReplyId = "bcmsg_wrongroot";
	const { msg, wire, client, pills, settle } = await mountBridgeMentions(t, {
		messageLookupCapability: 1,
		content: `[Alert A](bridge://${id}/${root}) [missing](bridge://${id}/${root}/${missingReplyId}) [wrong root](bridge://${id}/${root}/${mismatchReplyId})`,
		onRequest: (req, { msg: rootMsg, wire: liveWire }) => {
			if (req.op !== "team_bridge.messages.get") return null;
			if (liveWire.denied)
				return { status: 403, body: { detail: "Not a member" } };
			if (req.message_id === root) {
				return {
					status: 200,
					body: {
						result: structuredClone({ root: rootMsg, message: rootMsg }),
					},
				};
			}
			if (req.message_id === missingReplyId) {
				return {
					status: 404,
					body: {
						detail: { code: "message_not_found", message: "Reply deleted" },
					},
				};
			}
			if (req.message_id === mismatchReplyId) {
				return {
					status: 200,
					body: {
						result: structuredClone({
							root: { ...rootMsg, id: "bcmsg_otherroot" },
							message: {
								id: mismatchReplyId,
								conversation_id: id,
								seq: 99,
								thread_root_id: "bcmsg_otherroot",
								body: "OTHER ROOT SECRET",
								sender: {
									account_id: "acct_mira",
									kind: "human",
									display_label: "Mira",
								},
								origin: "human",
								created_at: "2026-12-16T21:00:00Z",
							},
						}),
					},
				};
			}
			return null;
		},
	});
	assert.equal(pills()[0].dataset.alertStatus, "firing");

	const mentionQuery = () =>
		client
			.getQueryCache()
			.findAll({ queryKey: [...uiMod.teamBridgeKeys.all, "mention"] })[0];

	// Hovering a 404 3-segment reply shows error ONLY in its hover card while
	// sibling [Alert A] keeps live status and active polling before, during, and after blur.
	for (const badIndex of [1, 2]) {
		act(() => pills()[badIndex].focus());
		await act(async () => {
			await advanceHoverTimers(300);
		});
		await settle();
		const card = document.querySelector("[data-lo-floating]");
		assert.ok(card?.textContent.includes("Messages could not be loaded."));
		assert.ok(!card?.textContent.includes("OTHER ROOT SECRET"));
		assert.equal(
			pills()[0].dataset.alertStatus,
			"firing",
			`sibling alert pill keeps firing status during bad reply hover #${badIndex}`,
		);
		assert.equal(
			mentionQuery()?.state.status,
			"success",
			"shared root query stays in success state so polling continues",
		);
		act(() => pills()[badIndex].blur());
		await act(async () => {
			await advanceHoverTimers(200);
		});
		assert.equal(document.querySelector("[data-lo-floating]"), null);
		assert.equal(
			pills()[0].dataset.alertStatus,
			"firing",
			`sibling alert pill keeps firing status after blurring bad reply #${badIndex}`,
		);
	}

	// Polling / refetch on the shared root query continues cleanly and picks up live updates.
	assert.equal(mentionQuery()?.state.status, "success");
	msg.alert_meta.status = "resolved";
	await act(async () =>
		client.invalidateQueries({
			queryKey: [...uiMod.teamBridgeKeys.all, "mention"],
		}),
	);
	await settle();
	assert.equal(pills()[0].dataset.alertStatus, "resolved");

	// 403 revocation on a 3-segment reply STILL throws on the shared root query
	// and clears live alert status across all sibling pills.
	wire.denied = true;
	act(() => pills()[1].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await settle();
	assert.equal(pills()[0].dataset.alertStatus, undefined);
	act(() => pills()[1].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});
	assert.equal(pills()[0].dataset.alertStatus, undefined);
	await unmountAll();

	// Cold hover on a 404 3-segment reply before initial root data arrives falls
	// back to reading rootId so valid siblings still populate live status while
	// the hovered 404 reply shows error copy.
	const initialGate = Promise.withResolvers();
	t.after(() => initialGate.resolve());
	const coldHover = await mountBridgeMentions(t, {
		messageLookupCapability: 1,
		hold: initialGate.promise,
		content: `[Alert A](bridge://${id}/${root}) [missing](bridge://${id}/${root}/${missingReplyId})`,
		onRequest: (req, { msg: rootMsg }) => {
			if (req.op !== "team_bridge.messages.get") return null;
			if (req.message_id === root) {
				return {
					status: 200,
					body: {
						result: structuredClone({ root: rootMsg, message: rootMsg }),
					},
				};
			}
			if (req.message_id === missingReplyId) {
				return {
					status: 404,
					body: {
						detail: { code: "message_not_found", message: "Not found" },
					},
				};
			}
			return null;
		},
	});
	coldHover.wire.hold = null;
	act(() => coldHover.pills()[1].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await coldHover.settle();
	await act(async () => initialGate.resolve());
	await coldHover.settle();
	assert.ok(
		document
			.querySelector("[data-lo-floating]")
			?.textContent.includes("Messages could not be loaded."),
	);
	assert.equal(
		coldHover.pills()[0].dataset.alertStatus,
		"firing",
		"cold-hover 404 reply falls back to rootId so sibling alert pill populates",
	);
	act(() => coldHover.pills()[1].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});
	await unmountAll();

	// Rapid hover + immediate blur while initial mount read is held in flight
	// never strands the shared query idle in pending.
	const rapidGate = Promise.withResolvers();
	t.after(() => rapidGate.resolve());
	const rapid = await mountBridgeMentions(t, {
		messageLookupCapability: 1,
		hold: rapidGate.promise,
		content: `[Alert A](bridge://${id}/${root})`,
	});
	rapid.wire.hold = null;
	act(() => rapid.pills()[0].focus());
	await act(async () => {
		await advanceHoverTimers(260);
	});
	act(() => rapid.pills()[0].blur());
	await act(async () => rapidGate.resolve());
	await act(async () => {
		await advanceHoverTimers(250);
	});
	await rapid.settle();
	assert.equal(
		rapid.pills()[0].dataset.alertStatus,
		"firing",
		"rapid hover+blur during initial fetch resumes and populates root status",
	);
});

test("Fallback thread reader handles member 422 legacy retry, bounded multi-page walk, and cursor cycles without team_bridge_message_lookup", async (t) => {
	const id = "bcv_1234abcd";
	const root = "bcmsg_alert";
	const targetReplyId = "bcmsg_page3";
	const makeReply = (seq, replyId, body) => ({
		id: replyId,
		conversation_id: id,
		seq,
		thread_root_id: root,
		body,
		sender: { account_id: "acct_mira", kind: "human", display_label: "Mira" },
		origin: "human",
		created_at: "2026-12-16T21:00:00Z",
	});

	// 1. Descending walk across >50-reply pages (finds reply on page 3).
	const descRun = await mountBridgeMentions(t, {
		messageLookupCapability: 0,
		content: `[page 3 reply](bridge://${id}/${root}/${targetReplyId})`,
		onRequest: (req, { msg }) => {
			if (req.op !== "team_bridge.messages.replies") return null;
			if (req.limit === 1) {
				return {
					status: 200,
					body: { result: structuredClone({ root: msg, replies: [] }) },
				};
			}
			if (req.order === "desc" && req.before_seq === undefined) {
				return {
					status: 200,
					body: {
						result: structuredClone({
							root: msg,
							replies: [makeReply(260, "bcmsg_p1", "Page 1 reply")],
							order: "desc",
							has_more: true,
							next_before_seq: 251,
						}),
					},
				};
			}
			if (req.order === "desc" && req.before_seq === 251) {
				return {
					status: 200,
					body: {
						result: structuredClone({
							root: msg,
							replies: [makeReply(210, "bcmsg_p2", "Page 2 reply")],
							order: "desc",
							has_more: true,
							next_before_seq: 201,
						}),
					},
				};
			}
			if (req.order === "desc" && req.before_seq === 201) {
				return {
					status: 200,
					body: {
						result: structuredClone({
							root: msg,
							replies: [
								makeReply(180, targetReplyId, "Located on descending page 3."),
							],
							order: "desc",
							has_more: false,
						}),
					},
				};
			}
			return null;
		},
	});
	act(() => descRun.pills()[0].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await descRun.settle();
	assert.ok(
		document
			.querySelector("[data-lo-floating]")
			?.textContent.includes("Located on descending page 3."),
	);
	assert.deepEqual(
		descRun.calls
			.filter((c) => c.op === "team_bridge.messages.replies" && c.limit === 50)
			.map((c) => ({ order: c.order, before_seq: c.before_seq })),
		[
			{ order: "desc", before_seq: undefined },
			{ order: "desc", before_seq: 251 },
			{ order: "desc", before_seq: 201 },
		],
	);
	act(() => descRun.pills()[0].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});
	await unmountAll();

	// 2. Member 422 invalid_request on order=desc retries without order and walks ascending pages via after_seq.
	const legacyRun = await mountBridgeMentions(t, {
		messageLookupCapability: 0,
		content: `[legacy reply](bridge://${id}/${root}/${targetReplyId})`,
		onRequest: (req, { msg }) => {
			if (req.op !== "team_bridge.messages.replies") return null;
			if (req.limit === 1) {
				return {
					status: 200,
					body: { result: structuredClone({ root: msg, replies: [] }) },
				};
			}
			if (req.order === "desc") {
				return {
					status: 422,
					body: {
						detail: { code: "invalid_request", message: "Unknown order" },
					},
				};
			}
			if (req.after_seq === undefined) {
				return {
					status: 200,
					body: {
						result: structuredClone({
							root: msg,
							replies: [makeReply(10, "bcmsg_l1", "Legacy page 1")],
							has_more: true,
							next_after_seq: 51,
						}),
					},
				};
			}
			if (req.after_seq === 51) {
				return {
					status: 200,
					body: {
						result: structuredClone({
							root: msg,
							replies: [
								makeReply(75, targetReplyId, "Located on legacy page 2."),
							],
							has_more: false,
						}),
					},
				};
			}
			return null;
		},
	});
	act(() => legacyRun.pills()[0].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await legacyRun.settle();
	assert.ok(
		document
			.querySelector("[data-lo-floating]")
			?.textContent.includes("Located on legacy page 2."),
	);
	assert.deepEqual(
		legacyRun.calls
			.filter((c) => c.op === "team_bridge.messages.replies" && c.limit === 50)
			.map((c) => ({ order: c.order, after_seq: c.after_seq })),
		[
			{ order: "desc", after_seq: undefined },
			{ order: undefined, after_seq: undefined },
			{ order: undefined, after_seq: 51 },
		],
	);
	act(() => legacyRun.pills()[0].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});
	await unmountAll();

	// 3. Bounded cap (6 pages max) + cycle guard stop runaway fallback walks cleanly.
	for (const cycle of [false, true]) {
		const cappedRun = await mountBridgeMentions(t, {
			messageLookupCapability: 0,
			content: `[missing reply](bridge://${id}/${root}/bcmsg_neverfound)`,
			onRequest: (req, { msg }) => {
				if (req.op !== "team_bridge.messages.replies") return null;
				if (req.limit === 1) {
					return {
						status: 200,
						body: { result: structuredClone({ root: msg, replies: [] }) },
					};
				}
				const cursor = req.before_seq ?? 600;
				const next = cycle && cursor === 550 ? 550 : cursor - 50;
				return {
					status: 200,
					body: {
						result: structuredClone({
							root: msg,
							replies: [],
							order: "desc",
							has_more: true,
							next_before_seq: next,
						}),
					},
				};
			},
		});
		act(() => cappedRun.pills()[0].focus());
		await act(async () => {
			await advanceHoverTimers(300);
		});
		await cappedRun.settle();
		const pagedCalls = cappedRun.calls.filter(
			(c) => c.op === "team_bridge.messages.replies" && c.limit === 50,
		);
		assert.deepEqual(
			pagedCalls.map((c) => c.before_seq ?? null),
			cycle ? [null, 550] : [null, 550, 500, 450, 400, 350],
			cycle
				? "fallback walk halts on repeated cursor"
				: "fallback walk stops at THREAD_WINDOW_PAGES (6 pages)",
		);
		act(() => cappedRun.pills()[0].blur());
		await act(async () => {
			await advanceHoverTimers(200);
		});
		await unmountAll();
	}
});

async function mountOwnerAuditMentions(
	t,
	{
		ownerAuditCapability = 1,
		messageLookupCapability = 0,
		tenants,
		memberList = { conversations: [] },
		memberListPromise = null,
		memberContinuationPromise = null,
		auditConversationsByTenant,
		auditNextPage,
		auditRepliesByRoot,
		auditMessageById,
		projectsByKey,
		content,
		extraElements = [],
		localEnabled = true,
	} = {},
) {
	const {
		QueryClient,
		QueryClientProvider,
		MemoryRouter,
		useLocation,
		teamBridgeKeys,
		radientUserKeys,
	} = uiMod;
	const client = new QueryClient({
		defaultOptions: { queries: { gcTime: 0, retry: false } },
	});
	const account = "acct_owner";
	const agentAccount = "acct_agent_aida";
	const tenant = "org_a";
	const dmId = "bcv_1f343049e46f4a548e394282628c5511";
	const dmMsgId = "bcmsg_3b0a206ea6f64282a271ae792c49b868";
	const dmReplyId = "bcmsg_reply0001";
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
			...(ownerAuditCapability
				? { team_bridge_owner_audit: ownerAuditCapability }
				: {}),
			...(messageLookupCapability
				? { team_bridge_message_lookup: messageLookupCapability }
				: {}),
			radient: 1,
		},
	});
	client.setQueryData(radientUserKeys.user(), { account: { id: account } });
	client.setQueryData(teamBridgeKeys.statusFor(account), {
		account_id: account,
		tenant_id: tenant,
		state: "ready",
		local: { enabled: localEnabled },
		status: {
			tenants: tenants ?? [
				{
					tenant_id: tenant,
					tenant_name: "Minerva",
					eligible: true,
					endpoint: null,
				},
			],
		},
	});
	const key = teamBridgeKeys.conversations(
		uiMod.TEAM_BRIDGE_ALL_SCOPE,
		account,
	);
	if (!memberListPromise) {
		client.setQueryData(key, memberList);
	}
	if (projectsByKey) {
		for (const [projectKey, detail] of Object.entries(projectsByKey)) {
			client.setQueryData(uiMod.projectKeys.detail(projectKey), detail);
		}
	}
	const defaultDm = {
		id: dmId,
		tenant_id: tenant,
		kind: "dm",
		name: null,
		visibility: "private",
		status: "active",
		members: [
			{
				account_id: agentAccount,
				kind: "agent",
				display_label: "Aida",
				role: "member",
				state: "active",
			},
			{
				account_id: "acct_sana_agent",
				kind: "agent",
				display_label: "Aida (Sana)",
				role: "member",
				state: "active",
			},
		],
		member_count: 2,
		agent: {
			account_id: agentAccount,
			display_label: "Aida",
			state: "active",
			joined_seq: 1,
		},
	};
	const defaultRoot = {
		id: dmMsgId,
		conversation_id: dmId,
		seq: 5,
		sender: {
			account_id: "acct_sana_agent",
			kind: "agent",
			display_label: "Aida (Sana)",
		},
		body: "QA rollout is green on cluster east.",
		origin: "agent",
		created_at: "2026-12-18T10:00:00Z",
		reply_count: 1,
		agent_delivery_status: "admitted",
	};
	const defaultReply = {
		id: dmReplyId,
		conversation_id: dmId,
		seq: 6,
		thread_root_id: dmMsgId,
		sender: {
			account_id: agentAccount,
			kind: "agent",
			display_label: "Aida",
		},
		body: "Copy that, logging the handoff now.",
		origin: "agent",
		created_at: "2026-12-18T10:01:00Z",
	};
	const wire = {
		denied: false,
		legacyReplies: false,
		root: structuredClone(defaultRoot),
		replies: [structuredClone(defaultReply)],
	};
	window.api = {
		desktop: {
			request: async (req) => {
				calls.push(req);
				if (req.op === "team_bridge.conversations.list") {
					if (!req.cursor && memberListPromise) {
						return {
							status: 200,
							body: { result: await memberListPromise },
						};
					}
					if (req.cursor && memberContinuationPromise) {
						return {
							status: 200,
							body: { result: await memberContinuationPromise },
						};
					}
					return { status: 200, body: { result: { conversations: [] } } };
				}
				if (req.op === "team_bridge.owner_audit.conversations") {
					if (auditNextPage) {
						const custom = await auditNextPage(req);
						if (custom) return custom;
					}
					const rows = auditConversationsByTenant
						? (auditConversationsByTenant[req.tenant_id] ?? [])
						: req.tenant_id === tenant
							? [defaultDm]
							: [];
					return {
						status: 200,
						body: { result: { conversations: rows, has_more: false } },
					};
				}
				if (req.op === "team_bridge.owner_audit.message") {
					if (wire.denied)
						return { status: 403, body: { detail: "Forbidden" } };
					if (auditMessageById) {
						const custom = await auditMessageById(req, wire);
						if (custom) return custom;
					}
					const selected =
						req.message_id === wire.root.id
							? wire.root
							: wire.replies.find((reply) => reply.id === req.message_id);
					if (!selected)
						return {
							status: 404,
							body: {
								detail: { code: "message_not_found", message: "Not found" },
							},
						};
					return {
						status: 200,
						body: {
							result: structuredClone({
								root: wire.root,
								message: selected,
							}),
						},
					};
				}
				if (req.op === "team_bridge.owner_audit.replies") {
					if (wire.denied)
						return { status: 403, body: { detail: "Forbidden" } };
					if (wire.legacyReplies && req.order === "desc") {
						return {
							status: 422,
							body: {
								detail: { code: "invalid_request", message: "Unknown order" },
							},
						};
					}
					if (auditRepliesByRoot) {
						const custom = await auditRepliesByRoot(req);
						if (custom) return custom;
					}
					return {
						status: 200,
						body: {
							result: structuredClone({
								root: wire.root,
								replies: wire.replies,
								has_more: false,
								...(req.order ? { order: req.order } : {}),
							}),
						},
					};
				}
				if (req.op === "team_bridge.messages.replies") {
					return {
						status: 200,
						body: {
							result: {
								root: {
									id: req.message_id,
									conversation_id: req.conversation_id,
									seq: 1,
									sender: {
										account_id: account,
										kind: "human",
										display_label: "Damian",
									},
									body: "Human channel message",
									origin: "human",
									created_at: "2026-12-18T09:00:00Z",
								},
								replies: [],
								has_more: false,
							},
						},
					};
				}
				if (req.op === "projects.get" && projectsByKey?.[req.key]) {
					return { status: 200, body: { result: projectsByKey[req.key] } };
				}
				return { status: 200, body: { result: {} } };
			},
		},
	};
	let latestLocation = null;
	function LocationTracker() {
		latestLocation = useLocation();
		return null;
	}
	const markdownText =
		content ??
		`[Aida (Sana)](bridge://${dmId}/${dmMsgId}) [Reply](bridge://${dmId}/${dmMsgId}/${dmReplyId})`;
	const node = renderInto(
		React.createElement(
			QueryClientProvider,
			{ client },
			React.createElement(
				MemoryRouter,
				{
					initialEntries: ["/chat/sess_aida"],
					future: { v7_startTransition: true, v7_relativeSplatPath: true },
				},
				React.createElement(LocationTracker),
				React.createElement(MarkdownRenderer, {
					content: markdownText,
					bridgeMentions: true,
				}),
				...extraElements,
			),
		),
	);
	const observe = async (visible) =>
		act(async () => {
			for (const o of observers) o.callback([{ isIntersecting: visible }]);
		});
	const settle = () =>
		act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	await observe(true);
	await settle();
	await settle();
	const pills = () =>
		Array.from(node.querySelectorAll("[data-lo-bridge-pill]"));
	return {
		account,
		agentAccount,
		tenant,
		dmId,
		dmMsgId,
		dmReplyId,
		node,
		calls,
		wire,
		client,
		pills,
		settle,
		observe,
		location: () => latestLocation,
	};
}

test("Owner Audit agent-to-agent DM resolves, shares lookup, previews safely, syncs errors, and navigates to audit path", async (t) => {
	const {
		account,
		agentAccount,
		tenant,
		dmId,
		dmMsgId,
		dmReplyId,
		calls,
		wire,
		client,
		pills,
		settle,
		location,
	} = await mountOwnerAuditMentions(t);
	assert.equal(pills().length, 2, "both agent-DM mentions render as chips");
	assert.equal(pills()[0].textContent, "Aida (Sana)");
	assert.equal(pills()[1].textContent, "Reply");
	const expectedRootPath = uiMod.teamBridgeAuditOpenPath({
		tenantId: tenant,
		conversationId: dmId,
		threadId: dmMsgId,
		messageId: dmMsgId,
	});
	const expectedReplyPath = uiMod.teamBridgeAuditOpenPath({
		tenantId: tenant,
		conversationId: dmId,
		threadId: dmMsgId,
		messageId: dmReplyId,
	});
	assert.equal(pills()[0].getAttribute("href"), `#${expectedRootPath}`);
	assert.equal(pills()[1].getAttribute("href"), `#${expectedReplyPath}`);

	// Shared lookup: two chips in view spend ONE owner_audit.conversations call and ONE replies call.
	const convCalls = calls.filter(
		(c) => c.op === "team_bridge.owner_audit.conversations",
	);
	assert.equal(convCalls.length, 1);
	assert.equal(convCalls[0].expected_account_id, account);
	assert.equal(convCalls[0].tenant_id, tenant);
	const initialRepliesCalls = calls.filter(
		(c) => c.op === "team_bridge.owner_audit.replies",
	);
	assert.equal(initialRepliesCalls.length, 1);
	assert.equal(initialRepliesCalls[0].limit, 1);

	// Cache isolation: Owner Audit data stays under ["team-bridge", "owner-audit", ...], never in member caches or with bodies.
	const auditQueries = client.getQueriesData({
		queryKey: ["team-bridge", "owner-audit"],
	});
	assert.ok(auditQueries.length >= 2);
	assert.ok(
		!JSON.stringify(auditQueries).includes(wire.root.body),
		"audit message body never lives in React Query cache",
	);
	assert.equal(
		client.getQueriesData({ queryKey: ["team-bridge", "mention"] }).length,
		0,
		"Owner Audit mention never writes to member mention cache",
	);

	// Hover/focus previews admitted agent message on chip 0.
	act(() => pills()[0].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await settle();
	const card0 = document.querySelector("[data-lo-floating]");
	assert.ok(card0, "hover card opens for agent-DM chip");
	assert.ok(card0.textContent.includes("Aida, Aida (Sana)"));
	assert.ok(card0.textContent.includes(wire.root.body));
	act(() => pills()[0].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});
	assert.equal(document.querySelector("[data-lo-floating]"), null);

	// Reply chip falls back cleanly when an older daemon refuses order=desc with 422 invalid_request.
	wire.legacyReplies = true;
	act(() => pills()[1].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await settle();
	const card1 = document.querySelector("[data-lo-floating]");
	assert.ok(card1?.textContent.includes(wire.replies[0].body));
	const replyCalls = calls.filter(
		(c) => c.op === "team_bridge.owner_audit.replies",
	);
	assert.ok(replyCalls.some((c) => c.order === "desc" && c.limit === 50));
	assert.ok(replyCalls.some((c) => c.order === undefined && c.limit === 50));
	act(() => pills()[1].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});

	// Held, rejected, unscreened, and null-body audit rows MUST NOT leak into hover preview.
	for (const unsafe of [
		{ agent_delivery_status: "held", hold_class: "awaiting_review" },
		{ agent_delivery_status: "rejected" },
		{ agent_delivery_status: "not_screened" },
		{
			agent_delivery_status: null,
			sender: {
				account_id: "acct_other_agent",
				kind: "agent",
				display_label: "Other",
			},
		},
	]) {
		assert.equal(
			uiMod.ownerAuditMessageAdmittedForPreview(
				{ ...wire.root, ...unsafe },
				agentAccount,
			),
			false,
		);
	}
	wire.root = {
		...wire.root,
		body: "HELD SECRET TEXT",
		agent_delivery_status: "held",
		hold_class: "awaiting_review",
	};
	act(() => pills()[0].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await settle();
	assert.ok(
		!document
			.querySelector("[data-lo-floating]")
			?.textContent.includes("HELD SECRET TEXT"),
		"held audit message text never leaks into hover excerpt",
	);
	act(() => pills()[0].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});

	// Duplicate-chip sync + error clearing on refusal (with alert status on root).
	wire.root = {
		...wire.root,
		origin: "integration",
		agent_delivery_status: "admitted",
		hold_class: undefined,
		alert_meta: { severity: "sev1", status: "firing", title: "Queue lag" },
	};
	await act(async () =>
		client.invalidateQueries({
			queryKey: ["team-bridge", "owner-audit", "mention"],
		}),
	);
	await settle();
	assert.deepEqual(
		pills().map((pill) => pill.dataset.alertStatus),
		["firing", "firing"],
	);
	wire.denied = true;
	act(() => pills()[0].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await settle();
	assert.deepEqual(
		pills().map((pill) => pill.dataset.alertStatus),
		[undefined, undefined],
		"refusal clears alert status across duplicate audit chips",
	);
	act(() => pills()[0].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});

	// Clicking chip navigates to the Owner Audit route!
	await act(async () => {
		pills()[0].dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
	});
	assert.equal(`${location().pathname}${location().search}`, expectedRootPath);

	// Sign-out immediately revokes audit chips.
	act(() => uiMod.beginRadientAuthoritySignOut(client));
	assert.equal(pills().length, 0);
});

test("Human-member conversations take precedence and never trigger Owner Audit while pending or matched", async (t) => {
	const memberId = "bcv_member1234";
	const memberRow = {
		id: memberId,
		kind: "channel",
		tenant_id: "org_a",
		status: "open",
		member: true,
		name: "Engineering",
		visibility: "private",
		agent_capable: true,
		created_by: "acct_owner",
		last_message_at: "2026-12-18T10:00:00Z",
		latest_seq: 1,
		last_read_seq: 1,
		unread_count: 0,
		muted: false,
		members: [],
	};
	// 1. Matched on page 1 -> ZERO owner_audit calls.
	const matched = await mountOwnerAuditMentions(t, {
		memberList: { conversations: [memberRow] },
		content: `[Engineering](bridge://${memberId})`,
	});
	assert.equal(matched.pills().length, 1);
	assert.ok(
		matched
			.pills()[0]
			.getAttribute("href")
			?.includes(`conversation=${memberId}`),
	);
	assert.equal(
		matched.calls.filter((c) => c.op.startsWith("team_bridge.owner_audit."))
			.length,
		0,
		"member match never invokes Owner Audit",
	);
	await unmountAll();

	// 2. While member list page 1 is pending -> ZERO owner_audit calls!
	const listDeferred = Promise.withResolvers();
	t.after(() => listDeferred.resolve({ conversations: [] }));
	const pendingPage1 = await mountOwnerAuditMentions(t, {
		memberListPromise: listDeferred.promise,
		content: "[Aida (Sana)](bridge://bcv_1f343049e46f4a548e394282628c5511)",
	});
	assert.equal(
		pendingPage1.calls.filter((c) =>
			c.op.startsWith("team_bridge.owner_audit."),
		).length,
		0,
		"Owner Audit waits while member list page 1 is pending",
	);
	await unmountAll();

	// 3. While member continuation pagination is pending -> ZERO owner_audit calls until settled!
	const contDeferred = Promise.withResolvers();
	t.after(() => contDeferred.resolve({ conversations: [], has_more: false }));
	const pendingCont = await mountOwnerAuditMentions(t, {
		memberList: {
			conversations: [{ ...memberRow, id: "bcv_unrelated01" }],
			has_more: true,
			next_cursor: "m_page2",
		},
		memberContinuationPromise: contDeferred.promise,
		content: "[Aida (Sana)](bridge://bcv_1f343049e46f4a548e394282628c5511)",
	});
	assert.equal(
		pendingCont.calls.filter((c) => c.op.startsWith("team_bridge.owner_audit."))
			.length,
		0,
		"Owner Audit waits while member continuation lookup is pending",
	);
	await act(async () =>
		contDeferred.resolve({ conversations: [], has_more: false }),
	);
	await pendingCont.settle();
	await pendingCont.settle();
	assert.equal(pendingCont.pills().length, 1);
	assert.equal(
		pendingCont.calls.filter(
			(c) => c.op === "team_bridge.owner_audit.conversations",
		).length,
		1,
		"Owner Audit runs only after member continuation settles without a match",
	);
});

test("Owner Audit mentions stay plain text with zero calls when capability is absent, local disabled, or no eligible orgs", async (t) => {
	const cases = [
		{ name: "capability absent", ownerAuditCapability: 0 },
		{ name: "local disabled", localEnabled: false },
		{
			name: "no eligible organizations",
			tenants: [
				{
					tenant_id: "org_a",
					tenant_name: "Minerva",
					eligible: false,
					endpoint: null,
				},
			],
		},
		{ name: "empty tenant list", tenants: [] },
	];
	for (const scenario of cases) {
		const { pills, calls } = await mountOwnerAuditMentions(t, scenario);
		assert.equal(pills().length, 0, `${scenario.name}: renders plain text`);
		assert.equal(
			calls.filter((c) => c.op.startsWith("team_bridge.owner_audit.")).length,
			0,
			`${scenario.name}: zero Owner Audit calls`,
		);
		await unmountAll();
	}
});

test("Owner Audit lookup caps paging at six pages and stops on cursor cycle", async (t) => {
	for (const cycle of [false, true]) {
		const { pills, calls, settle } = await mountOwnerAuditMentions(t, {
			content: "[Missing DM](bridge://bcv_missing9999)",
			auditNextPage: (req) => {
				const n = req.cursor ? Number(req.cursor.slice(1)) : 1;
				return {
					status: 200,
					body: {
						result: {
							conversations: [],
							has_more: true,
							next_cursor: cycle && n === 2 ? "p2" : `p${n + 1}`,
						},
					},
				};
			},
		});
		for (let i = 0; i < 8; i++) await settle();
		const cursors = calls
			.filter((c) => c.op === "team_bridge.owner_audit.conversations")
			.map((c) => c.cursor ?? "p1");
		assert.deepEqual(
			cursors,
			cycle ? ["p1", "p2"] : ["p1", "p2", "p3", "p4", "p5", "p6"],
		);
		assert.equal(pills().length, 0);
		await unmountAll();
	}
});

test("Owner Audit 2-segment reply link resolves via O(1) lookup, navigates to true root, and redacts unadmitted reply body", async (t) => {
	const dmId = "bcv_1f343049e46f4a548e394282628c5511";
	const dmMsgId = "bcmsg_3b0a206ea6f64282a271ae792c49b868";
	const dmReplyId = "bcmsg_reply0001";
	const { tenant, calls, wire, client, pills, settle, location } =
		await mountOwnerAuditMentions(t, {
			messageLookupCapability: 1,
			content: `[seq 6](bridge://${dmId}/${dmReplyId})`,
		});
	assert.equal(pills().length, 1);
	assert.equal(
		calls.filter((c) => c.op === "team_bridge.owner_audit.replies").length,
		0,
		"Owner Audit O(1) lookup bypasses owner_audit.replies",
	);
	assert.equal(
		calls.filter((c) => c.op === "team_bridge.owner_audit.message").length,
		1,
	);
	const expectedPath = uiMod.teamBridgeAuditOpenPath({
		tenantId: tenant,
		conversationId: dmId,
		threadId: dmMsgId,
		messageId: dmReplyId,
	});
	assert.equal(pills()[0].getAttribute("href"), `#${expectedPath}`);
	assert.ok(
		pills()[0].querySelector("svg.lucide-reply"),
		"2-segment Owner Audit reply pill uses Reply icon",
	);

	// Admitted reply previews sender + body excerpt on hover without error copy.
	act(() => pills()[0].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await settle();
	const card = document.querySelector("[data-lo-floating]");
	assert.ok(card?.textContent.includes(wire.replies[0].body));
	assert.ok(card?.textContent.includes("Aida"));
	assert.ok(!card?.textContent.includes("Messages could not be loaded."));
	act(() => pills()[0].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});

	// Cache isolation: no bodies in Owner Audit cache, zero entries in member cache.
	const auditQueries = client.getQueriesData({
		queryKey: ["team-bridge", "owner-audit"],
	});
	assert.ok(!JSON.stringify(auditQueries).includes(wire.replies[0].body));
	assert.equal(
		client.getQueriesData({ queryKey: ["team-bridge", "mention"] }).length,
		0,
	);

	// Held/unadmitted audit reply body MUST stay redacted on O(1) lookup hover!
	wire.replies[0] = {
		...wire.replies[0],
		sender: {
			account_id: "acct_sana_agent",
			kind: "agent",
			display_label: "Aida (Sana)",
		},
		body: "HELD AUDIT REPLY SECRET",
		agent_delivery_status: "held",
		hold_class: "awaiting_review",
	};
	act(() => pills()[0].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await settle();
	assert.ok(
		!document
			.querySelector("[data-lo-floating]")
			?.textContent.includes("HELD AUDIT REPLY SECRET"),
		"held audit reply text never leaks via O(1) lookup",
	);
	act(() => pills()[0].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});

	// Click navigates to Owner Audit path with true root thread + reply message!
	await act(async () => {
		pills()[0].dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
	});
	assert.equal(`${location().pathname}${location().search}`, expectedPath);
	await unmountAll();

	// Owner Audit 3-segment 404 reply isolates error to the hovered card without
	// clearing live alert status on a sibling Owner Audit root chip.
	const auditIsolation = await mountOwnerAuditMentions(t, {
		messageLookupCapability: 1,
		content: `[Audit Alert](bridge://${dmId}/${dmMsgId}) [Missing Audit Reply](bridge://${dmId}/${dmMsgId}/bcmsg_missingaudit)`,
		auditMessageById: (req, liveWire) => {
			if (req.message_id === dmMsgId) {
				return {
					status: 200,
					body: {
						result: structuredClone({
							root: {
								...liveWire.root,
								origin: "integration",
								alert_meta: {
									severity: "sev1",
									status: "firing",
									title: "Audit queue lag",
								},
							},
							message: {
								...liveWire.root,
								origin: "integration",
								alert_meta: {
									severity: "sev1",
									status: "firing",
									title: "Audit queue lag",
								},
							},
						}),
					},
				};
			}
			return {
				status: 404,
				body: {
					detail: { code: "message_not_found", message: "Outside window" },
				},
			};
		},
	});
	assert.equal(auditIsolation.pills()[0].dataset.alertStatus, "firing");
	act(() => auditIsolation.pills()[1].focus());
	await act(async () => {
		await advanceHoverTimers(300);
	});
	await auditIsolation.settle();
	assert.ok(
		document
			.querySelector("[data-lo-floating]")
			?.textContent.includes("Messages could not be loaded."),
	);
	assert.equal(
		auditIsolation.pills()[0].dataset.alertStatus,
		"firing",
		"Owner Audit sibling root chip keeps live alert status while bad 3-segment reply is hovered",
	);
	act(() => auditIsolation.pills()[1].blur());
	await act(async () => {
		await advanceHoverTimers(200);
	});
	assert.equal(
		auditIsolation.pills()[0].dataset.alertStatus,
		"firing",
		"Owner Audit sibling root chip keeps live alert status after blur",
	);
});

test("NotificationDetail renders interactive bridge:// chips only for positive local-session provenance", async (t) => {
	const memberId = "bcv_memberinbox1";
	const dmId = "bcv_1f343049e46f4a548e394282628c5511";
	const dmMsgId = "bcmsg_3b0a206ea6f64282a271ae792c49b868";
	const makeItem = (sessionId, extra = {}) => ({
		id: `n_${sessionId}`,
		source: "notify",
		priority: "normal",
		title: "Team Bridge summary",
		excerpt: "Summary ready",
		created_at: 1_760_000_000_000,
		updated_at: 1_760_000_000_000,
		seq: 1,
		revision: 1,
		read: false,
		read_via: null,
		dismissed: false,
		repeat_count: 1,
		session: { id: sessionId, title: "Aida" },
		...extra,
	});
	const makeDetail = (item) => ({
		item: {
			...item,
			body_md: `Updates from [Ops](bridge://${memberId}) and [Aida (Sana)](bridge://${dmId}/${dmMsgId}).`,
			links: [],
		},
		history: [],
		session: { id: item.session.id, title: item.session.title },
		anchor: null,
		projects: [],
		asks: [],
	});
	const noopProps = {
		loading: false,
		error: false,
		nowMs: 1_760_000_060_000,
		narrow: false,
		writesPaused: false,
		sessionDismissCount: 1,
		onClose: () => {},
		onStartChat: () => {},
		onToggleRead: () => {},
		onDismiss: () => {},
		onCopyLink: () => {},
		onOpenProject: () => {},
		onAsksSettled: () => {},
	};
	seedSessions([
		makeSessionRow({ session_id: "sess_local_notify", locality: "local" }),
		makeSessionRow({ session_id: "sess_remote_notify", locality: "remote" }),
		makeSessionRow({ session_id: "sess_fact_remote", locality: "local" }),
	]);
	uiMod.useCanonicalSessionsStore.setState((state) => ({
		placementFacts: {
			...state.placementFacts,
			sess_fact_remote: { locality: "remote", owner_device: "peer-1" },
		},
	}));

	const memberRow = {
		id: memberId,
		kind: "channel",
		tenant_id: "org_a",
		status: "open",
		member: true,
		name: "Ops",
		visibility: "private",
		agent_capable: true,
		created_by: "acct_owner",
		last_message_at: "2026-12-18T10:00:00Z",
		latest_seq: 1,
		last_read_seq: 1,
		unread_count: 0,
		muted: false,
		members: [],
	};
	const localItem = makeItem("sess_local_notify");
	const remoteItem = makeItem("sess_remote_notify");
	const factRemoteItem = makeItem("sess_fact_remote");
	const unknownItem = makeItem("sess_unknown_notify");
	const deletedItem = makeItem("sess_local_notify", {
		id: "n_deleted",
		conversation_deleted: true,
	});
	const { node } = await mountOwnerAuditMentions(t, {
		content: "no markdown mentions",
		memberList: { conversations: [memberRow] },
		extraElements: [
			localItem,
			remoteItem,
			factRemoteItem,
			unknownItem,
			deletedItem,
		].map((item) =>
			React.createElement(uiMod.NotificationDetail, {
				key: item.id,
				item,
				detail: makeDetail(item),
				...noopProps,
			}),
		),
	});
	const pillsIn = (id) =>
		Array.from(
			node.querySelectorAll(
				`[data-notification-detail="${id}"] [data-lo-bridge-pill]`,
			),
		);
	assert.equal(
		pillsIn(localItem.id).length,
		2,
		"local notification renders both member and Owner Audit bridge:// chips",
	);
	assert.ok(
		pillsIn(localItem.id)[0]
			.getAttribute("href")
			?.includes(`conversation=${memberId}`),
	);
	assert.ok(
		pillsIn(localItem.id)[1].getAttribute("href")?.includes(`audit=${dmId}`),
	);
	for (const blocked of [
		remoteItem,
		factRemoteItem,
		unknownItem,
		deletedItem,
	]) {
		assert.equal(
			pillsIn(blocked.id).length,
			0,
			`${blocked.id} must degrade bridge:// links to plain text`,
		);
		const section = node.querySelector(
			`[data-notification-detail="${blocked.id}"]`,
		);
		assert.ok(section?.textContent.includes("Ops"));
		assert.ok(section?.textContent.includes("Aida (Sana)"));
	}
});

test("m1: ProjectDetailScreen renders interactive bridge:// chips in project.progress only for verified local-session provenance", async (t) => {
	const memberId = "bcv_memberproj1";
	const dmId = "bcv_1f343049e46f4a548e394282628c5511";
	const dmMsgId = "bcmsg_3b0a206ea6f64282a271ae792c49b868";
	const nowMs = 1_760_000_060_000;
	const origElectron = window.electron;
	const origMatchMedia = window.matchMedia;
	window.electron = {
		ipcRenderer: {
			on: () => () => {},
			once: () => () => {},
			removeListener: () => {},
			removeAllListeners: () => {},
			send: () => {},
			invoke: async () => null,
		},
	};
	window.matchMedia ??= (query) => ({
		matches: false,
		media: query,
		onchange: null,
		addEventListener() {},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
		dispatchEvent: () => false,
	});
	t.after(() => {
		window.electron = origElectron;
		window.matchMedia = origMatchMedia;
	});

	seedSessions([
		makeSessionRow({ session_id: "sess_local_progress", locality: "local" }),
		makeSessionRow({ session_id: "sess_remote_progress", locality: "remote" }),
		makeSessionRow({
			session_id: "sess_fact_remote_progress",
			locality: "local",
		}),
	]);
	uiMod.useCanonicalSessionsStore.setState((state) => ({
		placementFacts: {
			...state.placementFacts,
			sess_fact_remote_progress: { locality: "remote", owner_device: "peer-1" },
		},
	}));

	const cases = [
		{ key: "proj_local", reporter: "sess_local_progress", allowed: true },
		{ key: "proj_empty", reporter: "", allowed: false },
		{ key: "proj_operator", reporter: "operator", allowed: false },
		{ key: "proj_remote", reporter: "sess_remote_progress", allowed: false },
		{
			key: "proj_fact_remote",
			reporter: "sess_fact_remote_progress",
			allowed: false,
		},
		{
			key: "proj_unloaded",
			reporter: "sess_unloaded_progress",
			allowed: false,
		},
	];
	const projectsByKey = Object.fromEntries(
		cases.map(({ key, reporter }) => [
			key,
			{
				project: {
					id: key,
					name: key,
					title: `Project ${key}`,
					description: "",
					owner: null,
					team: null,
					status: "active",
					tags: [],
					start_date: null,
					target_date: null,
					completed_at: null,
					estimate: null,
					estimate_unit: "points",
					milestones_completed: 0,
					milestones_total: 0,
					sessions: 0,
					live_sessions: 0,
					progress_stale: false,
					progress: `Updates from [Ops](bridge://${memberId}) and [Aida (Sana)](bridge://${dmId}/${dmMsgId}).`,
					progress_reported_by: reporter,
					progress_updated_at: nowMs / 1000 - 60,
					created_at: nowMs / 1000 - 3600,
					updated_at: nowMs / 1000 - 60,
					milestones: [],
					updates: [],
				},
				links: [],
			},
		]),
	);
	const memberRow = {
		id: memberId,
		kind: "channel",
		tenant_id: "org_a",
		status: "open",
		member: true,
		name: "Ops",
		visibility: "private",
		agent_capable: true,
		created_by: "acct_owner",
		last_message_at: "2026-12-18T10:00:00Z",
		latest_seq: 1,
		last_read_seq: 1,
		unread_count: 0,
		muted: false,
		members: [],
	};
	const { node, observe, settle } = await mountOwnerAuditMentions(t, {
		content: "no markdown mentions",
		memberList: { conversations: [memberRow] },
		projectsByKey,
		extraElements: cases.map(({ key }) =>
			React.createElement(
				"div",
				{ key, "data-project-detail-case": key },
				React.createElement(uiMod.ProjectDetailScreen, {
					projectKey: key,
					nowMs,
				}),
			),
		),
	});
	// Wait for projects.get queries to settle, then trigger IntersectionObserver
	// for any newly mounted BridgeMentionPill nodes inside ProjectDetailScreen.
	await settle();
	await observe(true);
	await settle();

	for (const { key, allowed } of cases) {
		const wrapper = node.querySelector(`[data-project-detail-case="${key}"]`);
		assert.ok(wrapper, `rendered ProjectDetailScreen for ${key}`);
		assert.ok(
			wrapper.textContent.includes("Ops") &&
				wrapper.textContent.includes("Aida (Sana)"),
			`progress text renders for ${key}`,
		);
		const pills = Array.from(wrapper.querySelectorAll("[data-lo-bridge-pill]"));
		if (allowed) {
			assert.equal(
				pills.length,
				2,
				"verified local progress reporter renders both member and Owner Audit bridge:// chips",
			);
			assert.ok(
				pills[0].getAttribute("href")?.includes(`conversation=${memberId}`),
			);
			assert.ok(pills[1].getAttribute("href")?.includes(`audit=${dmId}`));
		} else {
			assert.equal(
				pills.length,
				0,
				`${key} must fail closed and degrade bridge:// links to plain text`,
			);
		}
	}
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
	const spinnerSvg = pill.querySelector(".motion-safe\\:animate-spin");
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
				pill.querySelector(".motion-safe\\:animate-spin"),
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
		await advanceHoverTimers(300);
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
		await advanceHoverTimers(300);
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
		await advanceHoverTimers(300);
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
		await advanceHoverTimers(300);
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
		await advanceHoverTimers(300);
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
		await advanceHoverTimers(300);
	});
	let openCards = document.querySelectorAll("[data-lo-floating]");
	assert.equal(openCards.length, 1);
	assert.ok(openCards[0].textContent?.includes("Coordinated session"));

	// Focusing the PR pill closes the session pill hover card immediately
	act(() => {
		prTrigger.focus();
	});
	await act(async () => {
		await advanceHoverTimers(300);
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
		await advanceHoverTimers(300);
	});
	openCards = document.querySelectorAll("[data-lo-floating]");
	assert.equal(openCards.length, 1);
	assert.ok(openCards[0].textContent?.includes("Coordinated session"));
});
