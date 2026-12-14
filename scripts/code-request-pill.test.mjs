/**
 * Unit & jsdom tests for inline PR/MR pills:
 *  - Pure URL parser (`parseCodeRequestUrl`, `lookupCodeRequestRow`, `pillDisplayLabel`)
 *  - Label-collapse policy (`extractCollapsibleLabel`, `shouldCollapseCodeRequestLabel`)
 *  - Rendered DOM & markdown integration (`CodeRequestPill`, `MarkdownRenderer`,
 *    `StreamingMarkdown`, `CodeRequestsProvider`, `TeamBridgeMarkdown`, `ProjectMarkdown`)
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, afterEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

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
// Radix HoverCard / Popper observe ResizeObserver on mount in jsdom.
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

// Bundle pure URL module separately so we verify it has zero React/DOM deps.
const urlBundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/features/code-review/code-request-url";',
		resolveDir: ROOT,
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	logLevel: "silent",
});
const urlMod = await import(
	`data:text/javascript;base64,${Buffer.from(urlBundle.outputFiles[0].text).toString("base64")}`
);
const {
	canonicalCodeRequestKey,
	extractCollapsibleLabel,
	lookupCodeRequestRow,
	parseCodeRequestUrl,
	pillDisplayLabel,
	shouldCollapseCodeRequestLabel,
} = urlMod;

// Bundle shipped renderer components into a temp file under `node_modules/.cache`
// so externalized React/ReactDOM imports resolve to this process's React instance.
const EXTERNAL_REACT = /^(react|react-dom)(\/.*)?$/;
const BARE_SPECIFIER = /^[^./]/;
const CACHE_ROOT = join(ROOT, "node_modules", ".cache");
mkdirSync(CACHE_ROOT, { recursive: true });
const CACHE = mkdtempSync(
	join(CACHE_ROOT, `code-request-pill-${process.pid}-`),
);
after(() => rmSync(CACHE, { recursive: true, force: true }));

const uiBundle = await build({
	stdin: {
		contents: [
			'export { CodeRequestsProvider, indexCodeRequestRows } from "./src/renderer/src/features/code-review/code-requests-context";',
			'export { ConversationCodeRequestsProvider } from "./src/renderer/src/features/code-review/conversation-code-requests-provider";',
			'export { QueryClient, QueryClientProvider } from "@tanstack/react-query";',
			'export { defaultQueryOptions } from "./src/renderer/src/shared/api/query-client";',
			'export { codeRequestsKeys, SCAN_POLL_MS, useCodeRequests } from "./src/renderer/src/features/code-review/hooks/use-code-requests";',
			'export { CodeRequestPill, CodeRequestRowHoverCard, resolveCodeRequestHoverIdentity, resolveCodeRequestPill, codeRequestPillState } from "./src/renderer/src/features/code-review/components/code-request-pill";',
			'export { MarkdownRenderer, StreamingMarkdown } from "./src/renderer/src/features/chat/components/markdown-renderer";',
			'export { TeamBridgeMarkdown } from "./src/renderer/src/features/team-bridge/team-bridge-markdown";',
			'export { ProjectMarkdown } from "./src/renderer/src/features/projects/project-markdown";',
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
	CodeRequestsProvider,
	ConversationCodeRequestsProvider,
	CodeRequestPill,
	CodeRequestRowHoverCard,
	resolveCodeRequestHoverIdentity,
	MarkdownRenderer,
	StreamingMarkdown,
	TeamBridgeMarkdown,
	ProjectMarkdown,
	indexCodeRequestRows,
	QueryClient,
	QueryClientProvider,
	codeRequestsKeys,
	defaultQueryOptions,
	SCAN_POLL_MS,
	useCodeRequests,
} = uiMod;

const makeRow = (overrides = {}) => ({
	key: "github.com/damianvtran/local-operator-ui#2176",
	url: "https://github.com/damianvtran/local-operator-ui/pull/2176",
	forge: "github",
	host: "github.com",
	project: "damianvtran/local-operator-ui",
	number: 2176,
	relation: "opened",
	via: null,
	acted: [],
	mention: { sources: ["assistant"], count: 1, last_at: 1_700_000_000 },
	link_only: false,
	lanes: [],
	fetched_at: 1_700_000_000,
	stale: false,
	refresh_error: null,
	fetch_state: "ready",
	summary: {
		state: "open",
		draft: false,
		title: "feat(chat): inline PR/MR pills with hover previews",
		head_sha: "abc1234",
		head_ref: "feat/code-request-pills",
		base_ref: "main",
		author: "@damianvtran",
		body_excerpt: "Collapses canonical PR and MR links into compact pills.",
		ci: { status: "success", total: 12, passed: 12, failed: 0, pending: 0 },
		updated_at: 1_700_000_000,
		comments: 2,
	},
	...overrides,
});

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
};

afterEach(unmountAll);

/* ---- 1. URL parsing ----------------------------------------------------- */

test("parseCodeRequestUrl matches canonical public GitHub PR and GitLab MR URLs", () => {
	const gh = parseCodeRequestUrl(
		"https://github.com/damianvtran/local-operator-ui/pull/2176",
	);
	assert.deepEqual(gh, {
		forge: "github",
		host: "github.com",
		project: "damianvtran/local-operator-ui",
		number: 2176,
		key: "github.com/damianvtran/local-operator-ui#2176",
		url: "https://github.com/damianvtran/local-operator-ui/pull/2176",
		canonicalUrl: "https://github.com/damianvtran/local-operator-ui/pull/2176",
	});
	assert.equal(pillDisplayLabel(gh), "#2176");

	const ghTrailing = parseCodeRequestUrl(
		"HTTPS://WWW.GITHUB.COM:443/damianvtran/local-operator-ui/pull/2176/",
	);
	assert.equal(ghTrailing?.host, "www.github.com");
	assert.equal(
		ghTrailing?.key,
		"www.github.com/damianvtran/local-operator-ui#2176",
	);
	assert.equal(
		ghTrailing?.canonicalUrl,
		"https://www.github.com/damianvtran/local-operator-ui/pull/2176",
	);

	const gl = parseCodeRequestUrl(
		"https://gitlab.com/minervaai/services/core/-/merge_requests/42/",
	);
	assert.equal(gl?.forge, "gitlab");
	assert.equal(gl?.host, "gitlab.com");
	assert.equal(gl?.project, "minervaai/services/core");
	assert.equal(gl?.number, 42);
	assert.equal(gl?.key, "gitlab.com/minervaai/services/core!42");
	assert.equal(pillDisplayLabel(gl), "!42");

	const selfHostedGl = parseCodeRequestUrl(
		"https://gitlab.internal.example/platform/team/api/-/merge_requests/19",
	);
	assert.equal(selfHostedGl?.forge, "gitlab");
	assert.equal(selfHostedGl?.host, "gitlab.internal.example");
	assert.equal(
		selfHostedGl?.key,
		"gitlab.internal.example/platform/team/api!19",
	);
});

test("parseCodeRequestUrl rejects deep links, queries, fragments, non-PRs and contradicted hosts", () => {
	const rejected = [
		"https://github.com/o/r/pull/42/files",
		"https://github.com/o/r/pull/42/commits",
		"https://github.com/o/r/pull/42/checks",
		"https://github.com/o/r/pull/42#issuecomment-12345",
		"https://github.com/o/r/pull/42#",
		"https://github.com/o/r/pull/42?w=1",
		"https://github.com/o/r/pull/42?",
		"https://github.com/o/r/pull/new",
		"https://github.com/o/r/pull/0",
		"https://github.com/o/r/issues/42",
		"https://gitlab.com/o/r/-/merge_requests/42/diffs",
		"https://gitlab.com/o/r/-/merge_requests/42#note_99",
		"https://gitlab.com/o/r/pull/3",
		"https://github.com/o/r/-/merge_requests/3",
		"https://user:pass@github.com/o/r/pull/42",
		"javascript:alert(1)",
		"not-a-url",
	];
	for (const href of rejected) {
		assert.equal(parseCodeRequestUrl(href), null, `expected null for ${href}`);
	}
});

test("parseCodeRequestUrl admits public & self-hosted Gitea / Forgejo / Codeberg standalone while rejecting contradicted public hosts", () => {
	const giteaCases = [
		[
			"https://codeberg.org/forgejo/forgejo/pulls/42",
			"codeberg.org",
			"forgejo/forgejo",
			42,
			"codeberg.org/forgejo/forgejo#42",
		],
		[
			"https://www.codeberg.org/forgejo/forgejo/pulls/42/",
			"www.codeberg.org",
			"forgejo/forgejo",
			42,
			"www.codeberg.org/forgejo/forgejo#42",
		],
		[
			"https://gitea.com/gitea/tea/pulls/123",
			"gitea.com",
			"gitea/tea",
			123,
			"gitea.com/gitea/tea#123",
		],
		[
			"https://www.gitea.com/gitea/tea/pulls/123",
			"www.gitea.com",
			"gitea/tea",
			123,
			"www.gitea.com/gitea/tea#123",
		],
		[
			"https://git.example.com/org/repo/pulls/12",
			"git.example.com",
			"org/repo",
			12,
			"git.example.com/org/repo#12",
		],
	];
	for (const [href, host, project, number, key] of giteaCases) {
		const parsed = parseCodeRequestUrl(href, null);
		assert.ok(parsed, `expected standalone Gitea match for ${href}`);
		assert.equal(parsed.forge, "gitea");
		assert.equal(parsed.host, host);
		assert.equal(parsed.project, project);
		assert.equal(parsed.number, number);
		assert.equal(parsed.key, key);
		assert.equal(pillDisplayLabel(parsed), `#${number}`);
	}

	// Contradicted public hosts must never parse as Gitea (and gitea.com must not parse as GitHub/GitLab).
	for (const rejected of [
		"https://github.com/o/r/pulls/12",
		"https://gitlab.com/o/r/pulls/12",
		"https://bitbucket.org/o/r/pulls/12",
		"https://dev.azure.com/o/r/pulls/12",
		"https://gitea.com/o/r/pull/12",
		"https://gitea.com/o/r/-/merge_requests/12",
		"https://codeberg.org/o/r/pull/12",
		"https://codeberg.org/o/r/pulls/12/files",
	]) {
		assert.equal(
			parseCodeRequestUrl(rejected, null),
			null,
			`expected null for ${rejected}`,
		);
	}
});

test("parseCodeRequestUrl gates GHES, Bitbucket, Azure and Gerrit on knownRows and enforces matching forge", () => {
	const rows = indexCodeRequestRows([
		makeRow({
			key: "ghe.corp.example/eng/app#11",
			url: "https://ghe.corp.example/eng/app/pull/11",
			forge: "github",
			host: "ghe.corp.example",
			project: "eng/app",
			number: 11,
		}),
		makeRow({
			key: "git.corp.example/eng/app#7",
			url: "https://git.corp.example/eng/app/pulls/7",
			forge: "gitea",
			host: "git.corp.example",
			project: "eng/app",
			number: 7,
		}),
		makeRow({
			key: "bitbucket.org/acme/web#88",
			url: "https://bitbucket.org/acme/web/pull-requests/88",
			forge: "bitbucket",
			host: "bitbucket.org",
			project: "acme/web",
			number: 88,
		}),
		makeRow({
			key: "dev.azure.com/acme/core/_git/api#5",
			url: "https://dev.azure.com/acme/core/_git/api/pullrequest/5",
			forge: "azure",
			host: "dev.azure.com",
			project: "acme/core/_git/api",
			number: 5,
		}),
		makeRow({
			key: "gerrit.corp.example/infra/net#301",
			url: "https://gerrit.corp.example/c/infra/net/+/301",
			forge: "gerrit",
			host: "gerrit.corp.example",
			project: "infra/net",
			number: 301,
		}),
	]);

	const cases = [
		[
			"https://ghe.corp.example/eng/app/pull/11",
			"github",
			"ghe.corp.example/eng/app#11",
		],
		[
			"https://bitbucket.org/acme/web/pull-requests/88",
			"bitbucket",
			"bitbucket.org/acme/web#88",
		],
		[
			"https://dev.azure.com/acme/core/_git/api/pullrequest/5",
			"azure",
			"dev.azure.com/acme/core/_git/api#5",
		],
		[
			"https://gerrit.corp.example/c/infra/net/+/301",
			"gerrit",
			"gerrit.corp.example/infra/net#301",
		],
	];
	for (const [href, forge, key] of cases) {
		assert.equal(
			parseCodeRequestUrl(href),
			null,
			`${href} must not match without knownRows`,
		);
		const matched = parseCodeRequestUrl(href, rows);
		assert.equal(matched?.forge, forge);
		assert.equal(matched?.key, key);
	}

	// R1-2: ledger-gated branches must reject a matching `#` key whose row belongs to another forge.
	assert.equal(
		parseCodeRequestUrl("https://git.corp.example/eng/app/pull/7", rows),
		null,
	);
	assert.equal(
		parseCodeRequestUrl(
			"https://ghe.corp.example/eng/app/pull-requests/11",
			rows,
		),
		null,
	);
	assert.equal(
		parseCodeRequestUrl("https://ghe.corp.example/c/eng/app/+/11", rows),
		null,
	);
});

test("indexCodeRequestRows returns a stable singleton empty map and normalizes www. hosts symmetrically", () => {
	// R1-1: repeated empty calls return the exact same Map reference.
	const emptyA = indexCodeRequestRows([]);
	const emptyB = indexCodeRequestRows([]);
	assert.equal(emptyA, emptyB);
	assert.equal(emptyA.size, 0);

	// R1-5 / Q2: www. <-> apex normalization holds for GitHub, GitLab, Codeberg and Gitea.
	const hostPairs = [
		{
			forge: "github",
			apexHost: "github.com",
			wwwHost: "www.github.com",
			project: "damianvtran/local-operator-ui",
			number: 2176,
			sigil: "#",
			apexUrl: "https://github.com/damianvtran/local-operator-ui/pull/2176",
			wwwUrl: "https://www.github.com/damianvtran/local-operator-ui/pull/2176",
		},
		{
			forge: "gitlab",
			apexHost: "gitlab.com",
			wwwHost: "www.gitlab.com",
			project: "minervaai/minerva-skills",
			number: 57,
			sigil: "!",
			apexUrl:
				"https://gitlab.com/minervaai/minerva-skills/-/merge_requests/57",
			wwwUrl:
				"https://www.gitlab.com/minervaai/minerva-skills/-/merge_requests/57",
		},
		{
			forge: "gitea",
			apexHost: "codeberg.org",
			wwwHost: "www.codeberg.org",
			project: "forgejo/forgejo",
			number: 42,
			sigil: "#",
			apexUrl: "https://codeberg.org/forgejo/forgejo/pulls/42",
			wwwUrl: "https://www.codeberg.org/forgejo/forgejo/pulls/42",
		},
		{
			forge: "gitea",
			apexHost: "gitea.com",
			wwwHost: "www.gitea.com",
			project: "gitea/tea",
			number: 123,
			sigil: "#",
			apexUrl: "https://gitea.com/gitea/tea/pulls/123",
			wwwUrl: "https://www.gitea.com/gitea/tea/pulls/123",
		},
	];
	for (const item of hostPairs) {
		const apexRow = makeRow({
			key: `${item.apexHost}/${item.project}${item.sigil}${item.number}`,
			url: item.apexUrl,
			forge: item.forge,
			host: item.apexHost,
			project: item.project,
			number: item.number,
		});
		const apexMap = indexCodeRequestRows([apexRow]);
		const parsedWww = parseCodeRequestUrl(item.wwwUrl);
		assert.ok(parsedWww);
		assert.equal(lookupCodeRequestRow(parsedWww, apexMap), apexRow);

		const wwwRow = makeRow({
			key: `${item.wwwHost}/${item.project}${item.sigil}${item.number}`,
			url: item.wwwUrl,
			forge: item.forge,
			host: item.wwwHost,
			project: item.project,
			number: item.number,
		});
		const wwwMap = indexCodeRequestRows([wwwRow]);
		const parsedApex = parseCodeRequestUrl(item.apexUrl);
		assert.ok(parsedApex);
		assert.equal(lookupCodeRequestRow(parsedApex, wwwMap), wwwRow);

		// Explicit www. key takes precedence over apex when both exist.
		const both = new Map([
			[apexRow.key, apexRow],
			[wwwRow.key, wwwRow],
		]);
		assert.equal(lookupCodeRequestRow(parsedWww, both), wwwRow);
	}
	assert.equal(
		canonicalCodeRequestKey("GitHub.COM", "o/r", "github", 9),
		"github.com/o/r#9",
	);
});

/* ---- 2. Label collapse rules -------------------------------------------- */

test("shouldCollapseCodeRequestLabel collapses bare URLs and boilerplate shorthand only", () => {
	const ghUrl = "https://github.com/damianvtran/local-operator-ui/pull/2176";
	const gh = parseCodeRequestUrl(ghUrl);
	assert.ok(gh);

	for (const label of [
		ghUrl,
		`${ghUrl}/`,
		"HTTPS://GITHUB.COM/damianvtran/local-operator-ui/pull/2176",
		"github.com/damianvtran/local-operator-ui/pull/2176",
		"#2176",
		"PR #2176",
		"pr 2176",
		"Pull Request #2176",
		"local-operator-ui#2176",
		"damianvtran/local-operator-ui#2176",
		"DAMIANVTRAN/LOCAL-OPERATOR-UI #2176",
	]) {
		assert.equal(
			shouldCollapseCodeRequestLabel(label, gh, ghUrl),
			true,
			`expected "${label}" to collapse`,
		);
	}

	for (const preserved of [
		"the auth refactor",
		"PR #2176 — fix leak",
		"#99",
		"PR #99",
		"other-repo#2176",
		"!2176",
		"see #2176",
	]) {
		assert.equal(
			shouldCollapseCodeRequestLabel(preserved, gh, ghUrl),
			false,
			`expected "${preserved}" to stay an underlined link`,
		);
	}

	const glUrl =
		"https://gitlab.com/minervaai/minerva-skills/-/merge_requests/57";
	const gl = parseCodeRequestUrl(glUrl);
	assert.ok(gl);
	for (const label of [
		glUrl,
		"!57",
		"MR !57",
		"Merge Request 57",
		"minerva-skills!57",
		"minervaai/minerva-skills!57",
	]) {
		assert.equal(shouldCollapseCodeRequestLabel(label, gl, glUrl), true);
	}
	assert.equal(
		shouldCollapseCodeRequestLabel("MR !57 — docs", gl, glUrl),
		false,
	);
});

test("extractCollapsibleLabel rejects formatted React children", () => {
	assert.equal(extractCollapsibleLabel("#42"), "#42");
	assert.equal(extractCollapsibleLabel(["PR ", "#42"]), "PR #42");
	assert.equal(
		extractCollapsibleLabel([
			React.createElement("strong", null, "bold"),
			" (#42)",
		]),
		null,
	);
});

/* ---- 3. DOM rendering & markdown integration ---------------------------- */

test("MarkdownRenderer renders pills without data-lo-kind, preserves prose & deep links, and honours linkify=false", () => {
	const row = makeRow();
	const content = [
		"Shipped https://github.com/damianvtran/local-operator-ui/pull/2176 and [the auth refactor](https://github.com/damianvtran/local-operator-ui/pull/2176) plus https://github.com/damianvtran/local-operator-ui/pull/2176/files.",
	].join("\n");

	const container = renderInto(
		React.createElement(
			CodeRequestsProvider,
			{ rows: [row] },
			React.createElement(MarkdownRenderer, { content }),
		),
	);

	const pills = container.querySelectorAll("a[data-lo-code-request-pill]");
	assert.equal(pills.length, 1);
	const pill = pills[0];
	assert.equal(pill.textContent, "#2176");
	assert.equal(pill.getAttribute("target"), "_blank");
	assert.equal(pill.getAttribute("rel"), "noopener noreferrer");
	assert.equal(pill.getAttribute("data-code-request-state"), "open");
	assert.equal(pill.getAttribute("data-lo-kind"), null);
	assert.equal(pill.getAttribute("data-lo-target"), null);

	// Custom prose link and deep `/files` link stay normal `data-lo-kind="url"` anchors.
	const normalLinks = container.querySelectorAll('a[data-lo-kind="url"]');
	assert.equal(normalLinks.length, 2);
	assert.equal(normalLinks[0].textContent, "the auth refactor");
	assert.ok(normalLinks[1].getAttribute("href")?.endsWith("/files"));

	// linkify={false} suppresses PR/MR pills entirely.
	const noPills = renderInto(
		React.createElement(
			CodeRequestsProvider,
			{ rows: [row] },
			React.createElement(MarkdownRenderer, { content, linkify: false }),
		),
	);
	assert.equal(
		noPills.querySelectorAll("a[data-lo-code-request-pill]").length,
		0,
	);
});

// Keep the actual renderer, query cache, capability gate and desktop transport.
// Only the preload boundary is synthetic: the renderer never knows a forge login.
function Conversation({ sessionId, content, streaming }) {
	const ledger = useCodeRequests(sessionId, {
		visible: false,
		sessionLive: false,
		summaryOnly: true,
	});
	const data =
		!ledger.retryRefused &&
		(ledger.data?.session_id == null || ledger.data.session_id === sessionId)
			? ledger.data
			: undefined;
	return React.createElement(
		ConversationCodeRequestsProvider,
		{
			sessionId,
			rows: data?.rows ?? [],
			revision: data?.revision,
			retryRefused: ledger.retryRefused,
		},
		React.createElement(streaming ? StreamingMarkdown : MarkdownRenderer, {
			content,
		}),
	);
}

function previewLedger(t, list, capable = true, summary = null) {
	const client = new QueryClient({ defaultOptions: defaultQueryOptions });
	const calls = [];
	client.setQueryData(["desktop", "capabilities"], {
		desktop_available: true,
		features: { code_requests: Number(capable), desktop_feed: 1 },
	});
	let frame;
	window.api = {
		desktop: {
			request: async (request) => {
				calls.push(request);
				const result =
					request.summaryOnly && !summary
						? client.getQueryData(
								codeRequestsKeys.sessionSummary(request.sessionId),
							)
						: await (request.summaryOnly ? summary : list)(request);
				if (typeof result === "number") return { status: result, body: {} };
				if (result?.status != null) return result;
				return { status: 200, body: { result } };
			},
			feed: {
				subscribe: (listener) => {
					frame = listener;
					return () => {
						frame = undefined;
					};
				},
				watchState: () => () => {},
			},
		},
	};
	t.after(async () => {
		await unmountAll();
		client.clear();
		Reflect.deleteProperty(window, "api");
	});
	return {
		client,
		calls,
		revise: (sessionId, revision) =>
			frame({
				type: "code_requests",
				session_id: sessionId,
				payload: { revision },
			}),
		chat: (sessionId, content, compact = [], streaming = false) => {
			if (compact) {
				client.setQueryData(codeRequestsKeys.sessionSummary(sessionId), {
					summary_only: true,
					total_count: compact.length + 1,
					rows: compact,
				});
			}
			return React.createElement(
				QueryClientProvider,
				{ client },
				React.createElement(Conversation, { sessionId, content, streaming }),
			);
		},
	};
}

async function openPreview(pill, pointer = false) {
	await act(async () => {
		if (pointer) {
			pill.dispatchEvent(
				new window.MouseEvent("pointerover", { bubbles: true }),
			);
		} else {
			pill.focus();
		}
		// Radix's actual openDelay (same as the keyboard test below).
		await new Promise((resolve) => setTimeout(resolve, 300));
	});
	await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
	const card = document.querySelector("[data-lo-floating]");
	assert.ok(card);
	return card;
}

test("conversation hover resolves a merged GitHub PR absent from the compact ledger", async (t) => {
	const row = makeRow();
	row.summary.state = "merged";
	const { chat, calls, client } = previewLedger(t, () => ({ rows: [row] }));
	const sessionId = "abc123def456";
	const container = renderInto(chat(sessionId, `[#2176](${row.url})`));
	const pill = container.querySelector("a[data-lo-code-request-pill]");
	assert.ok(pill);
	await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
	assert.equal(pill.dataset.codeRequestState, "merged");
	assert.ok(pill.getAttribute("aria-label").includes("Merged"));
	const card = await openPreview(pill, true);
	assert.ok(card.textContent.includes(row.summary.title), card.textContent);
	assert.ok(card.textContent.includes(row.summary.body_excerpt));
	assert.ok(card.textContent.includes("Merged"));
	act(() => window.dispatchEvent(new window.Event("scroll")));
	const full = client
		.getQueryCache()
		.find({ queryKey: codeRequestsKeys.session(sessionId) });
	assert.equal(full.getObserversCount(), 1);
	assert.equal(pill.dataset.codeRequestState, "merged");
	assert.ok((await openPreview(pill)).textContent.includes(row.summary.title));
	assert.deepEqual(calls, [{ op: "code_requests.list", sessionId }]);
	assert.deepEqual(
		client.getQueryData(codeRequestsKeys.sessionSummary(sessionId)).rows,
		[],
	);
});

test("a streaming GitLab link missing from nonempty compact and cached rows follows the session feed in place", async (t) => {
	const sessionId = "abc123def456";
	const unrelated = makeRow();
	const mr = makeRow({
		forge: "gitlab",
		host: "gitlab.com",
		project: "group/sub/project",
		number: 57,
		key: "gitlab.com/group/sub/project!57",
		url: "https://gitlab.com/group/sub/project/-/merge_requests/57",
		summary: {
			...unrelated.summary,
			title: "Closed private MR",
			state: "closed",
			body_excerpt: "Members only",
		},
	});
	let current = {
		...mr,
		link_only: true,
		fetch_state: "pending",
		summary: null,
	};
	const { chat, calls, revise, client } = previewLedger(t, () => ({
		rows: [unrelated, current],
	}));
	client.setQueryData(codeRequestsKeys.session(sessionId), {
		rows: [unrelated],
	});
	const container = renderInto(
		chat(sessionId, `${mr.url}\n\nNext paragraph.`, [unrelated], true),
	);
	const trigger = container.querySelector("a[data-lo-code-request-pill]");
	const card = await openPreview(trigger);
	assert.ok(card.textContent.includes("Fetching"), card.textContent);
	assert.ok(!card.textContent.includes(unrelated.summary.title));
	act(() => revise("other", 1));
	assert.deepEqual(calls, [{ op: "code_requests.list", sessionId }]);
	current = mr;
	await act(async () => revise(sessionId, 2));
	await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
	assert.ok(card.textContent.includes(mr.summary.title), card.textContent);
	assert.ok(card.textContent.includes(mr.summary.body_excerpt));
	assert.ok(card.textContent.includes("Closed"));
	assert.equal(trigger.dataset.codeRequestState, "closed");
	assert.equal(calls.filter((request) => !request.summaryOnly).length, 2);
	act(() => window.dispatchEvent(new window.Event("scroll")));
	await act(async () => revise(sessionId, 3));
	assert.equal(
		calls.filter((request) => !request.summaryOnly).length,
		3,
		"the mounted trigger follows the feed after dismissal",
	);
});

test("a delayed scan gets a bounded follow-up without a feed frame, and preserves the access notice", async (t) => {
	const row = makeRow({
		link_only: true,
		summary: null,
		fetch_state: "unauthenticated",
		reason: "Sign in on this host",
	});
	// Start the fake clock before IPC arms its deadline so clearing it uses
	// the same clock and never leaves a real timeout behind.
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const scan = Promise.withResolvers();
	const { chat, calls } = previewLedger(t, () => {
		if (calls.length === 1) return scan.promise;
		const pending = { ...row, fetch_state: "pending", reason: null };
		return { rows: [calls.length === 2 ? pending : row], scan_state: "ready" };
	});
	try {
		const container = renderInto(chat("abc123def456", row.url));
		act(() => container.querySelector("a[data-lo-code-request-pill]").focus());
		await act(async () => t.mock.timers.tick(300));
		const card = document.querySelector("[data-lo-floating]");
		assert.ok(card.textContent.includes("Fetching"), card.textContent);
		await act(async () => scan.resolve({ scan_state: "refreshing", rows: [] }));
		await act(async () => t.mock.timers.tick(0));
		assert.ok(card.textContent.includes("Fetching"), card.textContent);
		await act(async () => t.mock.timers.tick(SCAN_POLL_MS));
		await act(async () => t.mock.timers.tick(0));
		assert.ok(card.textContent.includes("Fetching"), card.textContent);
		await act(async () => t.mock.timers.tick(SCAN_POLL_MS));
		await act(async () => t.mock.timers.tick(0));
		assert.ok(card.textContent.includes(row.reason), card.textContent);
		await act(async () => t.mock.timers.tick(SCAN_POLL_MS * 3));
		assert.equal(calls.length, 3);
	} finally {
		t.mock.timers.reset();
	}
});

// Flush TanStack's batched notification separately from each IPC / timer step.
function previewClock(t) {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	t.after(() => t.mock.timers.reset());
	return async (ms = 0) => {
		await act(async () => t.mock.timers.tick(ms));
		await act(async () => t.mock.timers.tick(0));
	};
}

for (const status of [401, 403]) {
	test(`desktop ${status} hides retained full and compact detail until a successful read`, async (t) => {
		const tick = previewClock(t);
		const row = makeRow();
		const session = "abc123def456";
		let answer = { rows: [row] };
		const { chat, calls } = previewLedger(t, () => answer);
		const pill = renderInto(
			chat(session, row.url, status === 401 ? [] : [row]),
		).querySelector("a");
		const hover = async () => {
			act(() =>
				pill.dispatchEvent(
					new window.MouseEvent("pointerover", { bubbles: true }),
				),
			);
			await tick(300);
			return document.querySelector("[data-lo-floating]");
		};
		const dismiss = () =>
			act(() => window.dispatchEvent(new window.Event("scroll")));
		assert.ok((await hover()).textContent.includes(row.summary.title));
		dismiss();
		await tick(11_000);
		answer = status;
		const refused = await hover();
		await tick(1_000); // retryDesktopQuery
		assert.equal(calls.length, 3);
		assert.ok(
			refused.textContent.includes("Open in browser"),
			refused.textContent,
		);
		assert.ok(!refused.textContent.includes(row.summary.title));
		assert.equal(pill.dataset.codeRequestState, "link-only");
		assert.ok(!pill.getAttribute("aria-label").includes(row.summary.title));
		dismiss();
		const next = Promise.withResolvers();
		answer = next.promise;
		const reopened = await hover();
		assert.ok(!reopened.textContent.includes(row.summary.title));
		next.resolve({ rows: [row] });
		await tick();
		assert.ok(reopened.textContent.includes(row.summary.title));
		assert.equal(pill.dataset.codeRequestState, "open");
	});
}

// Unlike the seeded badge fixtures, drive both session queries through IPC.
function mountedListings(t, answers, seeded = false) {
	const tick = previewClock(t);
	const session = "abc123def456";
	const row = makeRow();
	const ledger = previewLedger(
		t,
		() => answers.full,
		true,
		() => answers.compact,
	);
	const pill = renderInto(
		ledger.chat(session, row.url, seeded ? [row] : null),
	).querySelector("a");
	const open = async (focus = false) => {
		act(() => {
			if (focus) pill.focus();
			else
				pill.dispatchEvent(
					new window.MouseEvent("pointerover", { bubbles: true }),
				);
		});
		await tick(300);
		return document.querySelector("[data-lo-floating]");
	};
	const dismiss = () =>
		act(() => window.dispatchEvent(new window.Event("scroll")));
	return { ...ledger, tick, session, row, pill, open, dismiss };
}

for (const status of [401, 403]) {
	test(`renewed ${status === 401 ? "hover" : "focus"} recovers when both session reads were refused (${status})`, async (t) => {
		const answers = { compact: status, full: status };
		const { tick, session, row, pill, open, dismiss, calls } = mountedListings(
			t,
			answers,
		);
		await open();
		await tick(1_000);
		assert.ok(calls.some((request) => !request.summaryOnly));
		assert.ok(calls.some((request) => request.summaryOnly));
		assert.equal(pill.dataset.codeRequestState, "link-only");
		dismiss();
		const count = calls.length;
		await tick(12_000);
		assert.equal(calls.length, count);
		row.summary.state = "merged";
		answers.compact = { session_id: session, summary_only: true, rows: [] };
		answers.full = { session_id: session, rows: [row] };
		const card = await open(status === 403);
		await tick();
		assert.equal(pill.dataset.codeRequestState, "merged");
		assert.ok(card.textContent.includes(row.summary.body_excerpt));
		await tick(30_000);
		assert.deepEqual(calls.slice(count), [
			{ op: "code_requests.list", sessionId: session, summaryOnly: true },
			{ op: "code_requests.list", sessionId: session },
		]);
	});
}

test("a compact refusal followed by 503 never resurrects either cached listing", async (t) => {
	const answers = { full: { rows: [makeRow()] } };
	const { tick, session, row, pill, open, dismiss, client } = mountedListings(
		t,
		answers,
		true,
	);
	assert.ok((await open()).textContent.includes(row.summary.body_excerpt));
	dismiss();
	for (const status of [401, 503]) {
		answers.compact = status;
		void client.invalidateQueries({
			queryKey: codeRequestsKeys.sessionSummary(session),
		});
		await tick();
		await tick(1_000);
		assert.equal(pill.dataset.codeRequestState, "link-only", String(status));
		assert.ok(!pill.getAttribute("aria-label").includes(row.summary.title));
	}
	const card = await open();
	await tick(1_000);
	assert.ok(card.textContent.includes("Open in browser"), card.textContent);
	assert.ok(!card.textContent.includes(row.summary.body_excerpt));
	dismiss();
	// A fresh compact miss must not lift the refusal on a pre-refusal full
	// answer still inside staleTime. Only the full listing could restore it.
	answers.compact = { summary_only: true, rows: [] };
	answers.full = 503;
	await open();
	await tick(1_000);
	assert.equal(pill.dataset.codeRequestState, "link-only");
});

const mrUrl = "https://gitlab.com/group/project/-/merge_requests/57";

test("feed revisions keep resolved conversation pills and the open preview stable until a real update", async (t) => {
	const tick = previewClock(t);
	const session = "abc123def456";
	const pr = makeRow();
	const mr = makeRow(parseCodeRequestUrl(mrUrl));
	mr.summary.title = "MR awaiting review";
	const rows = [pr, mr];
	let full = { revision: 1, rows };
	let compact = { revision: 1, rows: [pr], summary_only: true };
	const { chat, calls, revise } = previewLedger(
		t,
		() => full,
		true,
		() => compact,
	);
	const container = renderInto(chat(session, `${pr.url} ${mr.url}`, null));
	const pills = [...container.querySelectorAll("a[data-lo-code-request-pill]")];
	assert.equal(pills.length, 2);
	act(() => pills[1].focus());
	await tick(300);
	const card = document.querySelector("[data-lo-floating]");
	const states = () => pills.map((pill) => pill.dataset.codeRequestState);
	assert.deepEqual(states(), ["open", "open"]);
	assert.ok(card.textContent.includes(mr.summary.title));
	const labels = pills.map((pill) => pill.getAttribute("aria-label"));
	// A flash can land and clear within one tick. Observe every committed
	// transition, not just the resolved state at the end of each act().
	const changes = [];
	const observer = new window.MutationObserver((records) => {
		for (const record of records) changes.push(record.oldValue);
	});
	observer.observe(container, {
		subtree: true,
		attributeOldValue: true,
		attributeFilter: ["data-code-request-state"],
	});
	t.after(() => observer.disconnect());
	const stable = (phase) => {
		assert.deepEqual(
			states(),
			["open", "open"],
			`${phase}: ${states()} | ${card.textContent}`,
		);
		assert.deepEqual(
			pills.map((pill) => pill.getAttribute("aria-label")),
			labels,
		);
		assert.ok(
			pills.every((pill) => pill.querySelector("svg.lucide-git-pull-request")),
		);
		assert.ok(card.textContent.includes(mr.summary.title), card.textContent);
		assert.deepEqual(changes, [], phase);
	};
	let superseded;
	for (const revision of [2, 3, 4, 5]) {
		const detail = Promise.withResolvers();
		const sample = Promise.withResolvers();
		full = detail.promise;
		compact = sample.promise;
		act(() => revise(session, revision));
		await tick();
		stable(`revision ${revision} in flight`);
		if (revision === 3) {
			superseded = { detail, sample };
			continue;
		}
		if (revision === 4) {
			superseded.sample.resolve({ revision: 3, rows: [], summary_only: true });
			superseded.detail.resolve({ revision: 3, rows: [] });
			await tick();
			stable("overtaken revision 3 returned");
		}
		sample.resolve({ revision, rows: [pr], summary_only: true });
		await tick();
		stable(`revision ${revision} compact only`);
		const merged = { ...mr, summary: { ...mr.summary, state: "merged" } };
		detail.resolve({ revision, rows: revision === 5 ? [pr, merged] : rows });
		await tick();
		if (revision < 5) stable(`revision ${revision} settled`);
	}
	assert.deepEqual(states(), ["open", "merged"]);
	assert.deepEqual(changes, ["open"]);
	assert.ok(card.textContent.includes("Merged"), card.textContent);
	await tick(60_000);
	assert.equal(calls.filter((request) => !request.summaryOnly).length, 5);
	assert.equal(calls.filter((request) => request.summaryOnly).length, 5);
});

test("a compact hit survives a sample miss, scan and pending row without suppressing preview follow-ups", async (t) => {
	const scan = Promise.withResolvers();
	const answers = {
		full: scan.promise,
		compact: { revision: 2, summary_only: true, rows: [] },
	};
	const { tick, session, row, pill, open, calls, revise } = mountedListings(
		t,
		answers,
		true,
	);
	assert.equal(calls.length, 0);
	assert.equal(pill.dataset.codeRequestState, "open");
	act(() => revise(session, 2));
	await tick();
	assert.equal(pill.dataset.codeRequestState, "open");
	const card = await open();
	const stable = () => {
		assert.ok(card.textContent.includes(row.summary.title), card.textContent);
		assert.equal(pill.dataset.codeRequestState, "open");
	};
	stable();
	scan.resolve({ revision: 2, scan_state: "refreshing", rows: [] });
	await tick();
	stable();
	answers.full = {
		revision: 3,
		scan_state: "ready",
		rows: [makeRow({ link_only: true, fetch_state: "pending", summary: null })],
	};
	await tick(SCAN_POLL_MS);
	stable();
	assert.equal(calls.length, 3);
	const merged = { ...row, summary: { ...row.summary, state: "merged" } };
	answers.full = { revision: 4, scan_state: "ready", rows: [merged] };
	await tick(SCAN_POLL_MS);
	assert.equal(pill.dataset.codeRequestState, "merged");
	assert.ok(card.textContent.includes("Merged"), card.textContent);
	await tick(SCAN_POLL_MS * 4);
	assert.equal(calls.length, 4);
});

for (const result of ["removed", "unauthenticated", 403]) {
	test(`a refresh ending in ${result} clears the prior summary even across another pending read`, async (t) => {
		const answers = {
			compact: { revision: 1, rows: [], summary_only: true },
			full: { revision: 1, rows: [makeRow()] },
		};
		const { tick, session, row, pill, open, revise } = mountedListings(
			t,
			answers,
		);
		const card = await open();
		const refresh = Promise.withResolvers();
		answers.full = refresh.promise;
		act(() => revise(session, 2));
		await tick();
		assert.ok(
			card.textContent.includes(row.summary.body_excerpt),
			card.textContent,
		);
		const link = makeRow({
			link_only: true,
			fetch_state: "unauthenticated",
			summary: null,
			reason: "Sign in on this host",
		});
		refresh.resolve(
			result === 403
				? result
				: {
						revision: 2,
						scan_state: "ready",
						rows: result === "removed" ? [] : [link],
					},
		);
		await tick();
		assert.equal(pill.dataset.codeRequestState, "link-only");
		if (result === 403) await tick(1_000);
		assert.ok(
			card.textContent.includes(
				result === "unauthenticated" ? link.reason : "Open in browser",
			),
			card.textContent,
		);
		assert.ok(!pill.getAttribute("aria-label").includes(row.summary.title));
		answers.full = {
			revision: 3,
			rows: [{ ...link, fetch_state: "pending", reason: null }],
		};
		act(() => revise(session, 3));
		await tick();
		assert.equal(pill.dataset.codeRequestState, "pending");
		assert.ok(card.textContent.includes("Fetching"), card.textContent);
		assert.ok(!card.textContent.includes(row.summary.body_excerpt));
	});
}

for (const result of ["ready", "missing", "session_not_found"]) {
	test(`a focused pill drops its last summary on index removal (${result})`, async (t) => {
		const answers = {
			compact: { revision: 9, rows: [], summary_only: true },
			full: { revision: 9, rows: [makeRow()] },
		};
		const { tick, session, row, pill, open, revise, calls, client } =
			mountedListings(t, answers);
		const card = await open(true);
		assert.equal(pill.dataset.codeRequestState, "open");
		// Warm the feed watermark, not just the two query caches.
		const summary = { ...row.summary, state: "merged", title: "Delivered" };
		answers.full = { revision: 10, rows: [{ ...row, summary }] };
		const fullFirst = result === "missing";
		answers.compact = {
			summary_only: true,
			revision: 10,
			rows: fullFirst ? answers.full.rows : [],
		};
		act(() => revise(session, 10));
		await tick();
		const held = () => {
			assert.equal(pill.dataset.codeRequestState, "merged");
			assert.ok(pill.getAttribute("aria-label").includes(summary.title));
			assert.ok(card.textContent.includes(summary.body_excerpt));
		};
		held();
		const detail = Promise.withResolvers();
		const sample = Promise.withResolvers();
		answers.full = detail.promise;
		answers.compact = sample.promise;
		const deleted = result === "session_not_found";
		act(() => revise(session, deleted ? 11 : 0));
		await tick();
		held();
		assert.equal(calls.length, 6);
		const cleared = () => {
			assert.equal(document.activeElement, pill);
			assert.ok(card.isConnected);
			assert.equal(pill.dataset.codeRequestState, "link-only");
			assert.ok(!pill.getAttribute("aria-label").includes(summary.title));
			assert.ok(!pill.querySelector("svg.lucide-git-merge"));
			assert.ok(!card.textContent.includes(summary.body_excerpt));
		};
		if (deleted) {
			answers.full = answers.compact = {
				status: 404,
				body: { detail: { code: result, params: { session_id: session } } },
			};
			detail.resolve(answers.full);
			sample.resolve(answers.compact);
			await tick();
			await tick(1_000); // retryDesktopQuery
			cleared();
			act(() => revise(session, 0));
			await tick();
			await tick(1_000);
		} else {
			answers.full = { revision: 0, rows: [], scan_state: result };
			answers.compact = { ...answers.full, summary_only: true, total_count: 0 };
			if (fullFirst) {
				detail.resolve(answers.full);
				await tick();
				cleared(); // Don't fall back to the previous compact hit.
				sample.resolve(answers.compact);
			} else {
				sample.resolve(answers.compact);
				await tick();
				held();
				detail.resolve(answers.full);
			}
			await tick();
			assert.equal(calls.length, 6, "no catch-up to the deleted index");
		}
		cleared();
		await tick(SCAN_POLL_MS); // One existing append follow-up for a ready miss.
		const reads = calls.length;
		await tick(60_000);
		assert.equal(client.isFetching(), 0);
		assert.equal(calls.length, reads);
		cleared();
	});
}

for (const scan of ["ready", "missing"]) {
	test(`a first-frame reset clears a focused summary despite a failed compact refresh (${scan})`, async (t) => {
		const answers = {
			compact: { revision: 9, rows: [], summary_only: true },
			full: { revision: 9, rows: [makeRow()] },
		};
		const { tick, session, row, pill, open, revise, calls, client } =
			mountedListings(t, answers);
		const card = await open(true);
		const detail = Promise.withResolvers();
		const sample = Promise.withResolvers();
		answers.full = detail.promise;
		answers.compact = sample.promise;
		act(() => revise(session, 0)); // Both queries know r9, the feed never did.
		await tick();
		assert.equal(pill.dataset.codeRequestState, "open");
		assert.ok(card.textContent.includes(row.summary.body_excerpt));

		const cleared = () => {
			assert.equal(document.activeElement, pill);
			assert.ok(card.isConnected);
			assert.equal(pill.dataset.codeRequestState, "link-only");
			assert.ok(!pill.getAttribute("aria-label").includes(row.summary.title));
			assert.ok(!card.textContent.includes(row.summary.body_excerpt));
		};
		answers.full = { revision: 0, rows: [], scan_state: scan };
		detail.resolve(answers.full);
		await tick();
		cleared(); // The compact read is still in flight.
		assert.equal(calls.length, 4, "no catch-up to the removed index");
		answers.compact = 503;
		sample.resolve(answers.compact);
		await tick();
		await tick(1_000); // retryDesktopQuery
		await tick(60_000);
		const queryKey = codeRequestsKeys.sessionSummary(session);
		assert.equal(client.getQueryState(queryKey).error.status, 503);
		assert.equal(client.getQueryData(queryKey).revision, 9);
		assert.equal(client.isFetching(), 0);
		assert.equal(calls.length, scan === "ready" ? 6 : 5); // One ready-miss follow-up.
		cleared();

		// A newer sample can arrive independently, before another feed frame.
		const summary = { ...row.summary, state: "closed", title: "Closed later" };
		answers.compact = {
			revision: 10,
			summary_only: true,
			rows: [{ ...row, summary }],
		};
		await act(() => client.refetchQueries({ queryKey }));
		await tick();
		assert.equal(pill.dataset.codeRequestState, "closed");
		assert.ok(card.textContent.includes(summary.title));
	});
}

test("a reset joined to the first full read waits for one post-reset answer", async (t) => {
	const first = Promise.withResolvers();
	const answers = {
		compact: { revision: 9, summary_only: true, rows: [makeRow()] },
		full: first.promise,
	};
	const { tick, session, row, pill, open, revise, calls } = mountedListings(
		t,
		answers,
	);
	const card = await open(true);
	const merged = { ...row, summary: { ...row.summary, state: "merged" } };
	answers.compact = { revision: 10, summary_only: true, rows: [merged] };
	act(() => revise(session, 10));
	await tick();
	assert.equal(pill.dataset.codeRequestState, "merged");
	const reset = Promise.withResolvers();
	answers.full = reset.promise;
	answers.compact = { revision: 0, summary_only: true, rows: [] };
	act(() => revise(session, 0));
	await tick();
	first.resolve({ revision: 10, rows: [row] });
	await tick();
	assert.equal(pill.dataset.codeRequestState, "merged");
	assert.ok(card.textContent.includes(row.summary.body_excerpt));
	reset.resolve({ revision: 0, rows: [], scan_state: "missing" });
	await tick();
	assert.equal(pill.dataset.codeRequestState, "link-only");
	assert.equal(calls.filter((call) => !call.summaryOnly).length, 2);
});

test("a superseded empty revision zero and an active reset scan keep the focused summary", async (t) => {
	const answers = {
		compact: { revision: 9, rows: [], summary_only: true },
		full: { revision: 9, rows: [makeRow()] },
	};
	const { tick, session, row, pill, open, revise, calls } = mountedListings(
		t,
		answers,
	);
	const card = await open(true);
	const held = () => {
		assert.equal(pill.dataset.codeRequestState, "open");
		assert.ok(card.textContent.includes(row.summary.body_excerpt));
	};
	answers.full = { revision: 0, rows: [], scan_state: "ready" };
	answers.compact = { ...answers.full, summary_only: true };
	act(() => revise(session, 10));
	await tick();
	await tick(); // Even the one catch-up missed r10. This isn't a removal.
	held();
	const scan = Promise.withResolvers();
	answers.full = scan.promise;
	answers.compact = { ...answers.compact, scan_state: "refreshing" };
	act(() => revise(session, 0));
	await tick();
	held();
	scan.resolve({ revision: 0, rows: [], scan_state: "refreshing" });
	await tick();
	held();
	const reads = calls.length;
	answers.full = { revision: 0, rows: [], scan_state: "ready" };
	await tick(SCAN_POLL_MS);
	assert.equal(calls.length, reads + 1);
	assert.equal(pill.dataset.codeRequestState, "link-only");
	assert.ok(!card.textContent.includes(row.summary.body_excerpt));
});

for (const next of ["session", "request", "host"]) {
	test(`a held MR summary cannot cross a change of ${next}`, async (t) => {
		const tick = previewClock(t);
		const session = "abc123def456";
		const mr = makeRow(parseCodeRequestUrl(mrUrl));
		let full = { revision: 1, rows: [mr] };
		const { chat, revise } = previewLedger(t, () => full);
		const container = renderInto(chat(session, mr.url));
		const { root } = mountedRoots.at(-1);
		const pill = container.querySelector("a[data-lo-code-request-pill]");
		act(() => pill.focus());
		await tick(300);
		full = { revision: 2, scan_state: "refreshing", rows: [] };
		act(() => revise(session, 2));
		await tick();
		assert.equal(pill.dataset.codeRequestState, "open");
		assert.ok(document.body.textContent.includes(mr.summary.title));
		const url =
			next === "host"
				? mr.url.replace("gitlab.com", "gitlab.example.org")
				: next === "request"
					? mr.url.replace("57", "58")
					: mr.url;
		act(() =>
			root.render(chat(next === "session" ? "def456abc123" : session, url)),
		);
		await tick();
		// Reusing the mounted anchor exercises the snapshot guard, not unmount.
		assert.ok(pill === container.querySelector("a[data-lo-code-request-pill]"));
		assert.equal(pill.dataset.codeRequestState, "link-only");
		assert.ok(!pill.getAttribute("aria-label").includes(mr.summary.title));
		assert.ok(!document.body.textContent.includes(mr.summary.body_excerpt));
	});
}

for (const compactFirst of [true, false]) {
	test(`a late compact attention row cannot displace newer mounted status (compact first: ${compactFirst})`, async (t) => {
		const compact = Promise.withResolvers();
		const full = Promise.withResolvers();
		const {
			tick,
			session,
			row: old,
			pill,
			open,
			dismiss,
			calls,
			client,
			revise,
		} = mountedListings(t, { compact: compact.promise, full: full.promise });
		old.summary.ci.status = "failure";
		const current = makeRow();
		current.summary.state = "merged";
		act(() => revise(session, 2));
		await tick();
		const resolveCompact = () =>
			compact.resolve({ summary_only: true, revision: 1, rows: [old] });
		const resolveFull = () => full.resolve({ revision: 2, rows: [current] });
		for (const resolve of compactFirst
			? [resolveCompact, resolveFull]
			: [resolveFull, resolveCompact]) {
			resolve();
			await tick();
			assert.notEqual(pill.dataset.codeRequestState, "open");
		}
		assert.equal(pill.dataset.codeRequestState, "merged");
		assert.ok((await open()).textContent.includes("Merged"));
		dismiss();
		await tick(60_000);
		assert.equal(pill.dataset.codeRequestState, "merged");
		assert.ok(pill.getAttribute("aria-label").includes("Merged"));
		assert.ok(pill.querySelector("svg.lucide-git-merge"));
		assert.equal(
			client
				.getQueryCache()
				.find({ queryKey: codeRequestsKeys.session(session) })
				.getObserversCount(),
			1,
		);
		assert.equal(calls.length, 2);
	});
}

for (const sampled of [true, false]) {
	test(`a late first GET cannot supersede a newer frame (compact match: ${sampled})`, async (t) => {
		const tick = previewClock(t);
		const row = makeRow();
		const session = "abc123def456";
		const first = Promise.withResolvers();
		const second = Promise.withResolvers();
		let reads = 0;
		const { chat, client, revise } = previewLedger(t, () =>
			++reads === 1 ? first.promise : second.promise,
		);
		const pill = renderInto(chat(session, row.url)).querySelector("a");
		act(() => pill.focus());
		await tick(300);
		const card = document.querySelector("[data-lo-floating]");
		act(() => {
			client.setQueryData(codeRequestsKeys.sessionSummary(session), {
				summary_only: true,
				revision: sampled ? 2 : 1, // omitted case must rely on the frame
				rows: sampled ? [row] : [],
			});
			revise(session, 2);
		});
		await tick();
		assert.equal(card.textContent.includes(row.summary.title), sampled);
		const old = makeRow({
			link_only: true,
			fetch_state: "unauthenticated",
			reason: "Obsolete denial",
			summary: null,
		});
		first.resolve({ revision: 1, rows: [old] });
		await tick();
		assert.ok(!card.textContent.includes(old.reason), card.textContent);
		assert.equal(card.textContent.includes(row.summary.title), sampled);
		assert.equal(reads, 2);
		second.resolve({ revision: 2, rows: [row] });
		await tick();
		assert.ok(card.textContent.includes(row.summary.title), card.textContent);
		await tick(SCAN_POLL_MS * 4);
		assert.equal(reads, 2);
	});
}

test("a mounted chip, streamed miss, scan and pending row progress once without feed or fallback flicker", async (t) => {
	const tick = previewClock(t);
	const row = makeRow();
	const session = "abc123def456";
	const scan = Promise.withResolvers();
	const answers = [
		{ scan_state: "ready", rows: [] },
		scan.promise,
		{
			scan_state: "ready",
			rows: [
				makeRow({ link_only: true, fetch_state: "pending", summary: null }),
			],
		},
		{ scan_state: "ready", rows: [row] },
	];
	const { chat, calls, client } = previewLedger(t, () => answers.shift());
	const pill = renderInto(chat(session, row.url)).querySelector("a");
	act(() => pill.focus());
	await tick(120);
	assert.equal(calls.length, 1);
	assert.equal(
		client
			.getQueryCache()
			.find({ queryKey: codeRequestsKeys.session(session) })
			.getObserversCount(),
		1,
	);
	assert.equal(document.querySelector("[data-lo-floating]"), null);
	await tick(180);
	const card = document.querySelector("[data-lo-floating]");
	assert.equal(calls.length, 1);
	assert.ok(card.textContent.includes("Open in browser"));
	await tick(SCAN_POLL_MS);
	assert.equal(calls.length, 2);
	assert.ok(card.textContent.includes("Open in browser"), card.textContent);
	scan.resolve({ scan_state: "refreshing", rows: [] });
	await tick();
	await tick(SCAN_POLL_MS);
	assert.ok(card.textContent.includes("Fetching"), card.textContent);
	await tick(SCAN_POLL_MS);
	assert.ok(card.textContent.includes(row.summary.title), card.textContent);
	await tick(SCAN_POLL_MS * 4);
	assert.equal(calls.length, 4);
});

test("one shared read colors mounted states, with no idle or prose-only reads", async (t) => {
	const tick = previewClock(t);
	const session = "abc123def456";
	const cases = [
		["merged", "git-merge", "success", true],
		["closed", "git-pull-request-closed", "danger", true],
		["open", "git-pull-request", "info"],
		["draft", "git-pull-request-draft", "warning", true],
		["unknown", "link-2", "ink-dim"],
		["pending", "clock-3", "ink-dim"],
	];
	const rows = cases.map(([state, , , draft], i) => {
		const row = makeRow({ number: 2176 + i });
		row.url = row.url.replace("2176", String(row.number));
		row.key = parseCodeRequestUrl(row.url).key;
		row.summary.draft = Boolean(draft);
		row.summary.state = state === "draft" ? "open" : state;
		if (state === "pending") {
			row.summary = null;
			row.link_only = true;
			row.fetch_state = state;
		}
		return row;
	});
	const { chat, calls, client } = previewLedger(t, () => ({ rows }));
	const container = renderInto(chat(session, `[read more](${rows[0].url})`));
	const { root } = mountedRoots.at(-1);
	const full = () =>
		client
			.getQueryCache()
			.find({ queryKey: codeRequestsKeys.session(session) });
	assert.equal(full()?.getObserversCount() ?? 0, 0);
	act(() => root.render(chat(session, rows[0].url, [rows[0]])));
	assert.equal(calls.length, 0, "already in the compact sample");
	const content = Array(7)
		.fill(rows.map((row) => row.url).join(" "))
		.join("\n\n");
	act(() => root.render(chat(session, content)));
	await tick();
	const pills = container.querySelectorAll("a[data-lo-code-request-pill]");
	assert.equal(pills.length, rows.length * 7);
	for (const [i, pill] of pills.entries()) {
		const [state, shape, tone] = cases[i % cases.length];
		assert.equal(pill.dataset.codeRequestState, state);
		const icon = pill.querySelector("svg");
		assert.ok(icon.classList.contains(`lucide-${shape}`), icon.outerHTML);
		assert.ok(icon.classList.contains(`text-${tone}`));
		assert.ok(pill.classList.contains("text-ink"));
		assert.ok(
			pill
				.getAttribute("aria-label")
				.toLowerCase()
				.includes(state === "pending" ? "fetching" : state),
		);
	}
	assert.equal(full().getObserversCount(), 1);
	await tick(SCAN_POLL_MS * 15);
	act(() => root.render(chat("def456abc123", "Plain prose.")));
	await tick();
	assert.equal(full().getObserversCount(), 0);
	assert.deepEqual(calls, [{ op: "code_requests.list", sessionId: session }]);
});

test("a stale catch-up does not loop or show an obsolete summary", async (t) => {
	const tick = previewClock(t);
	const row = makeRow();
	const session = "abc123def456";
	const { chat, client, calls } = previewLedger(t, () => ({
		revision: 1,
		rows: [row],
	}));
	const view = chat(session, row.url);
	client.setQueryData(codeRequestsKeys.sessionSummary(session), {
		revision: 2,
		rows: [],
	});
	const pill = renderInto(view).querySelector("a");
	act(() => pill.focus());
	await tick(300);
	await tick();
	await tick(SCAN_POLL_MS * 15);
	assert.equal(pill.dataset.codeRequestState, "link-only");
	assert.ok(!document.body.textContent.includes(row.summary.title));
	assert.equal(calls.length, 2);
});

for (const y of [122, 402, 660]) {
	test(`a delayed preview at y=${y} starts on the side that can fit the summary`, async (t) => {
		const tick = previewClock(t);
		const row = makeRow();
		const pending = Promise.withResolvers();
		const { chat, calls } = previewLedger(t, () => pending.promise);
		const pill = renderInto(chat("abc123def456", row.url)).querySelector("a");
		const { innerHeight } = window;
		window.innerHeight = 720;
		// jsdom has no layout: supply both dimensions Radix uses for collisions.
		Object.defineProperties(document.documentElement, {
			clientHeight: { configurable: true, value: window.innerHeight },
			clientWidth: { configurable: true, value: window.innerWidth },
		});
		t.after(() => {
			window.innerHeight = innerHeight;
			Reflect.deleteProperty(document.documentElement, "clientHeight");
			Reflect.deleteProperty(document.documentElement, "clientWidth");
		});
		pill.getBoundingClientRect = () => new DOMRect(240, y, 74, 18);
		act(() => pill.focus());
		await tick(300);
		const card = document.querySelector("[data-lo-floating]");
		const side = y === 660 ? "top" : "bottom";
		assert.equal(card.dataset.side, side);
		assert.ok(card.textContent.includes("Fetching"));
		pending.resolve({ rows: [row] });
		await tick();
		assert.ok(card.textContent.includes(row.summary.title));
		assert.equal(card.dataset.side, side);
		assert.equal(calls.length, 1);
	});
}

test("switching conversations drops the previous session's detail even for the same URL", async (t) => {
	const row = makeRow();
	const { chat, calls } = previewLedger(t, ({ sessionId }) => ({
		session_id: sessionId,
		rows: sessionId === "abc123def456" ? [row] : [],
	}));
	const container = renderInto(chat("abc123def456", row.url));
	const card = await openPreview(
		container.querySelector("a[data-lo-code-request-pill]"),
	);
	assert.ok(card.textContent.includes(row.summary.title));
	await act(async () =>
		mountedRoots.at(-1).root.render(chat("def456abc123", row.url)),
	);
	await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
	assert.ok(!card.textContent.includes(row.summary.title));
	assert.ok(card.textContent.includes("Open in browser"), card.textContent);
	assert.deepEqual(
		calls.map((request) => request.sessionId),
		["abc123def456", "def456abc123"],
	);
});

test("capability-off, draft and provider-less previews stay URL-only even with a cached full answer", async (t) => {
	const row = makeRow();
	const sessionId = "abc123def456";
	const { chat, calls, client } = previewLedger(
		t,
		() => ({ rows: [row] }),
		false,
	);
	client.setQueryData(codeRequestsKeys.session(sessionId), { rows: [row] });
	const container = renderInto(chat(sessionId, row.url));
	const card = await openPreview(
		container.querySelector("a[data-lo-code-request-pill]"),
	);
	assert.ok(card.textContent.includes("Open in browser"));
	const pill = React.createElement(CodeRequestPill, {
		href: row.url,
		parsed: parseCodeRequestUrl(row.url),
		row: null,
		open: true,
	});
	renderInto(
		React.createElement(
			ConversationCodeRequestsProvider,
			{ rows: [], sessionId },
			pill,
		),
	);
	renderInto(React.createElement(QueryClientProvider, { client }, pill));
	renderInto(
		React.createElement(ConversationCodeRequestsProvider, { rows: [] }, pill),
	);
	assert.equal(document.querySelectorAll("[data-lo-floating]").length, 4);
	assert.ok(!document.body.textContent.includes(row.summary.title));
	assert.deepEqual(calls, []);
});

test("StreamingMarkdown suppresses pills in an open block and renders them once closed", () => {
	const row = makeRow();
	const openContent =
		"Still typing https://github.com/damianvtran/local-operator-ui/pull/2176";
	const openEl = renderInto(
		React.createElement(
			CodeRequestsProvider,
			{ rows: [row] },
			React.createElement(StreamingMarkdown, { content: openContent }),
		),
	);
	assert.equal(
		openEl.querySelectorAll("a[data-lo-code-request-pill]").length,
		0,
	);

	const closedContent = `${openContent}\n\nNext paragraph.`;
	const closedEl = renderInto(
		React.createElement(
			CodeRequestsProvider,
			{ rows: [row] },
			React.createElement(StreamingMarkdown, { content: closedContent }),
		),
	);
	assert.equal(
		closedEl.querySelectorAll("a[data-lo-code-request-pill]").length,
		1,
	);
});

test("CodeRequestPill hover card renders rich metadata, strips double @@, and degrades gracefully for older backends", async () => {
	const richRow = makeRow();
	const parsed = parseCodeRequestUrl(richRow.url);
	assert.ok(parsed);

	renderInto(
		React.createElement(CodeRequestPill, {
			href: richRow.url,
			parsed,
			row: richRow,
			open: true,
		}),
	);

	const bodyText = document.body.textContent ?? "";
	assert.ok(bodyText.includes("damianvtran/local-operator-ui#2176"));
	assert.ok(
		bodyText.includes("feat(chat): inline PR/MR pills with hover previews"),
	);
	assert.ok(bodyText.includes("feat/code-request-pills \u2192 main"));
	assert.ok(bodyText.includes("@damianvtran"));
	assert.equal(bodyText.includes("@@damianvtran"), false);
	assert.ok(bodyText.includes("12/12 passed"));
	assert.ok(
		bodyText.includes(
			"Collapses canonical PR and MR links into compact pills.",
		),
	);

	// Older backend omitting head_ref, base_ref, author, body_excerpt.
	await unmountAll();
	const minimalRow = makeRow({
		summary: {
			state: "merged",
			draft: false,
			title: "Legacy summary without optional fields",
			head_sha: "1234567",
			ci: null,
			updated_at: 1_700_000_000,
			comments: null,
		},
	});
	renderInto(
		React.createElement(CodeRequestPill, {
			href: minimalRow.url,
			parsed,
			row: minimalRow,
			open: true,
		}),
	);
	const minimalText = document.body.textContent ?? "";
	assert.ok(minimalText.includes("Legacy summary without optional fields"));
	assert.equal(minimalText.includes("Branch"), false);
	assert.equal(minimalText.includes("Author"), false);
	assert.equal(minimalText.includes("Checks"), false);

	// Pending state & fallback with no row.
	await unmountAll();
	const pendingRow = makeRow({
		link_only: true,
		fetch_state: "pending",
		summary: null,
	});
	renderInto(
		React.createElement(CodeRequestPill, {
			href: pendingRow.url,
			parsed,
			row: pendingRow,
			open: true,
		}),
	);
	assert.ok(
		(document.body.textContent ?? "").includes("Fetching current state…"),
	);

	await unmountAll();
	const selfHostedUrl = "https://gitlab.internal/team/api/-/merge_requests/12";
	const selfHostedParsed = parseCodeRequestUrl(selfHostedUrl);
	assert.ok(selfHostedParsed);
	renderInto(
		React.createElement(CodeRequestPill, {
			href: selfHostedUrl,
			parsed: selfHostedParsed,
			row: null,
			open: true,
		}),
	);
	assert.ok(
		(document.body.textContent ?? "").includes("Open on gitlab.internal"),
	);
});

test("TeamBridgeMarkdown and ProjectMarkdown collapse GitHub, GitLab and Gitea links while keeping hold proofs literal", () => {
	const md =
		"Review https://github.com/damianvtran/local-operator-ui/pull/2176, https://gitlab.com/minervaai/minerva-skills/-/merge_requests/57, and https://codeberg.org/forgejo/forgejo/pulls/42";
	const bridge = renderInto(React.createElement(TeamBridgeMarkdown, null, md));
	assert.deepEqual(
		Array.from(
			bridge.querySelectorAll("a[data-lo-code-request-pill]"),
			(el) => el.textContent,
		),
		["#2176", "!57", "#42"],
	);

	const proof = renderInto(
		React.createElement(TeamBridgeMarkdown, { showDestinations: true }, md),
	);
	assert.equal(
		proof.querySelectorAll("a[data-lo-code-request-pill]").length,
		0,
	);

	const project = renderInto(React.createElement(ProjectMarkdown, null, md));
	assert.deepEqual(
		Array.from(
			project.querySelectorAll("a[data-lo-code-request-pill]"),
			(el) => el.textContent,
		),
		["#2176", "!57", "#42"],
	);
});

test("Hover card splits header number span, includes self-hosted host, sets dir=ltr on metadata, renders Gitea glyph and clickable fallback link", async () => {
	// D1 / U4 / R1-4 / Q4: rich GitHub hover card header & LTR metadata.
	const richRow = makeRow();
	const richParsed = parseCodeRequestUrl(richRow.url);
	assert.ok(richParsed);
	renderInto(
		React.createElement(CodeRequestPill, {
			href: richRow.url,
			parsed: richParsed,
			row: richRow,
			open: true,
		}),
	);
	const card = document.querySelector("[data-lo-floating]");
	assert.ok(card);
	const headerLink = card.querySelector("a");
	assert.ok(headerLink);
	assert.equal(headerLink.getAttribute("dir"), "ltr");
	assert.equal(
		headerLink.getAttribute("title"),
		"damianvtran/local-operator-ui#2176",
	);
	const headerSpans = headerLink.querySelectorAll("span");
	assert.equal(headerSpans.length, 2);
	assert.equal(headerSpans[0].textContent, "damianvtran/local-operator-ui");
	assert.ok(headerSpans[0].className.includes("truncate"));
	assert.equal(headerSpans[1].textContent, "#2176");
	assert.ok(headerSpans[1].className.includes("shrink-0"));

	const dds = card.querySelectorAll("dd");
	assert.ok(dds.length >= 2);
	assert.equal(dds[0].getAttribute("dir"), "ltr");
	assert.equal(dds[1].getAttribute("dir"), "ltr");

	// D5: Gitea forge glyph renders distinct teacup SVG.
	await unmountAll();
	const giteaUrl = "https://codeberg.org/forgejo/forgejo/pulls/42";
	const giteaParsed = parseCodeRequestUrl(giteaUrl);
	assert.ok(giteaParsed);
	renderInto(
		React.createElement(CodeRequestPill, {
			href: giteaUrl,
			parsed: giteaParsed,
			row: null,
			open: true,
		}),
	);
	assert.ok(
		document.querySelector('[data-lo-floating] svg[data-forge-glyph="gitea"]'),
		"expected distinct Gitea SVG glyph inside hover card",
	);

	// D6 / U5 / U7 / D3 / U2: self-hosted link-only fallback includes host in header & aria-label and renders clickable <a> footer.
	await unmountAll();
	const selfHostedUrl =
		"https://gitlab.internal/platform/core/-/merge_requests/128";
	const selfHostedParsed = parseCodeRequestUrl(selfHostedUrl);
	assert.ok(selfHostedParsed);
	renderInto(
		React.createElement(CodeRequestPill, {
			href: selfHostedUrl,
			parsed: selfHostedParsed,
			row: null,
			open: true,
		}),
	);
	const trigger = document.querySelector("a[data-lo-code-request-pill]");
	assert.ok(trigger);
	assert.ok(
		(trigger.getAttribute("aria-label") ?? "").includes(
			"gitlab.internal/platform/core!128",
		),
	);
	const selfHostedCard = document.querySelector("[data-lo-floating]");
	assert.ok(selfHostedCard);
	const anchors = selfHostedCard.querySelectorAll("a");
	assert.equal(
		anchors.length,
		2,
		"expected header link + clickable fallback footer link",
	);
	assert.equal(
		anchors[0].getAttribute("title"),
		"gitlab.internal/platform/core!128",
	);
	assert.equal(
		anchors[0].querySelectorAll("span")[0].textContent,
		"gitlab.internal/platform/core",
	);
	assert.equal(anchors[0].querySelectorAll("span")[1].textContent, "!128");
	assert.equal(anchors[1].getAttribute("href"), selfHostedUrl);
	assert.equal(anchors[1].getAttribute("target"), "_blank");
	assert.equal(anchors[1].getAttribute("rel"), "noopener noreferrer");
	assert.ok((anchors[1].textContent ?? "").includes("Open on gitlab.internal"));

	// U7: pending & unauthenticated states announce status in aria-label.
	await unmountAll();
	const pendingRow = makeRow({
		link_only: true,
		fetch_state: "pending",
		summary: null,
	});
	renderInto(
		React.createElement(CodeRequestPill, {
			href: richRow.url,
			parsed: richParsed,
			row: pendingRow,
		}),
	);
	const pendingTrigger = document.querySelector("a[data-lo-code-request-pill]");
	assert.ok(
		(pendingTrigger?.getAttribute("aria-label") ?? "").includes(
			"fetching its current state",
		),
	);
});

test("Keyboard copy shortcut, live-region announcement, ArrowDown/Escape focus, scroll dismissal, and single-card coordination", async () => {
	const copiedUrls = [];
	const origNavigator = Object.getOwnPropertyDescriptor(
		globalThis,
		"navigator",
	);
	const origWindowNavigator = Object.getOwnPropertyDescriptor(
		window,
		"navigator",
	);
	const fakeClipboard = {
		writeText: async (text) => {
			copiedUrls.push(text);
		},
	};
	Object.defineProperty(window, "navigator", {
		configurable: true,
		value: { clipboard: fakeClipboard },
	});
	Object.defineProperty(globalThis, "navigator", {
		configurable: true,
		value: { clipboard: fakeClipboard },
	});

	try {
		const url1 = "https://github.com/damianvtran/local-operator-ui/pull/2176";
		const url2 =
			"https://gitlab.com/minervaai/minerva-skills/-/merge_requests/57";
		const parsed1 = parseCodeRequestUrl(url1);
		const parsed2 = parseCodeRequestUrl(url2);
		assert.ok(parsed1 && parsed2);

		const openEvents1 = [];
		const openEvents2 = [];
		renderInto(
			React.createElement(
				"div",
				null,
				React.createElement(CodeRequestPill, {
					href: url1,
					parsed: parsed1,
					row: makeRow(),
					onOpenChange: (next) => openEvents1.push(next),
				}),
				React.createElement(CodeRequestPill, {
					href: url2,
					parsed: parsed2,
					row: null,
					onOpenChange: (next) => openEvents2.push(next),
				}),
			),
		);

		const pills = document.querySelectorAll("a[data-lo-code-request-pill]");
		assert.equal(pills.length, 2);

		// U3 / U7: Cmd/Ctrl+C on focused pill with empty selection copies URL and updates aria-live region.
		const liveRegions = document.querySelectorAll('[aria-live="polite"]');
		assert.equal(liveRegions.length, 2);
		assert.equal(liveRegions[0].textContent, "");

		await act(async () => {
			pills[0].dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "c",
					metaKey: true,
					bubbles: true,
					cancelable: true,
				}),
			);
			await Promise.resolve();
			await Promise.resolve();
		});
		assert.deepEqual(copiedUrls, [url1]);
		assert.equal(liveRegions[0].textContent, "Copied");

		// Open pill 1 via focus + wait past 250ms openDelay.
		await act(async () => {
			pills[0].focus();
			await new Promise((r) => setTimeout(r, 300));
		});
		assert.equal(document.querySelectorAll("[data-lo-floating]").length, 1);

		// U3: ArrowDown moves focus into Copy button; Escape closes card and returns focus to trigger.
		await act(async () => {
			pills[0].dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "ArrowDown",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		const copyBtn = document.querySelector("[data-lo-floating] button");
		assert.ok(copyBtn);
		assert.equal(document.activeElement, copyBtn);

		await act(async () => {
			copyBtn.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
					cancelable: true,
				}),
			);
			await new Promise((r) => setTimeout(r, 300));
		});
		assert.equal(
			document.querySelectorAll("[data-lo-floating]").length,
			0,
			"Escape must close card and not re-open on focus return",
		);
		assert.equal(document.activeElement, pills[0]);

		// R1-3: scroll dismissal closes uncontrolled hover card AND notifies onOpenChange(false).
		await act(async () => {
			pills[0].blur();
			pills[0].focus();
			await new Promise((r) => setTimeout(r, 300));
		});
		assert.equal(document.querySelectorAll("[data-lo-floating]").length, 1);
		openEvents1.length = 0;
		await act(async () => {
			window.dispatchEvent(new window.Event("scroll"));
		});
		assert.equal(document.querySelectorAll("[data-lo-floating]").length, 0);
		assert.deepEqual(openEvents1, [false]);

		// U8: opening pill 2 immediately closes pill 1 so at most one hover card is open.
		await act(async () => {
			pills[0].blur();
			pills[0].focus();
			await new Promise((r) => setTimeout(r, 300));
		});
		assert.equal(document.querySelectorAll("[data-lo-floating]").length, 1);
		openEvents1.length = 0;
		await act(async () => {
			// Dispatch focusin on pill 2 WITHOUT blurring pill 1 (simulating pointer hover on pill 1 + keyboard focus on pill 2).
			pills[1].dispatchEvent(
				new window.FocusEvent("focusin", { bubbles: true }),
			);
			await new Promise((r) => setTimeout(r, 300));
		});
		assert.equal(
			document.querySelectorAll("[data-lo-floating]").length,
			1,
			"opening pill 2 must close pill 1 so only one hover card stays open",
		);
		assert.ok(openEvents1.includes(false));
		assert.ok(openEvents2.includes(true));
	} finally {
		if (origWindowNavigator) {
			Object.defineProperty(window, "navigator", origWindowNavigator);
		}
		if (origNavigator) {
			Object.defineProperty(globalThis, "navigator", origNavigator);
		}
	}
});

test("CodeRequestRowHoverCard resolves custom self-hosted identities, marks user content, and preserves trigger click", () => {
	const customRow = makeRow({
		key: "git.internal.example/team/svc!88",
		url: "https://git.internal.example/custom/prefix/team/svc/mr/88",
		forge: "gitlab",
		host: "",
		project: "team/svc",
		number: 88,
	});
	assert.deepEqual(resolveCodeRequestHoverIdentity(customRow), {
		forge: "gitlab",
		host: "git.internal.example",
		project: "team/svc",
		number: 88,
	});

	let clicks = 0;
	const container = renderInto(
		React.createElement(
			CodeRequestRowHoverCard,
			{
				row: customRow,
				side: "left",
				align: "start",
				sideOffset: 10,
				open: true,
			},
			React.createElement(
				"button",
				{
					type: "button",
					onClick: () => {
						clicks += 1;
					},
				},
				"Open PR",
			),
		),
	);

	const btn = container.querySelector("button");
	assert.ok(btn);
	act(() => {
		btn.click();
	});
	assert.equal(clicks, 1);

	const card = document.querySelector("[data-lo-floating]");
	assert.ok(card);
	assert.equal(card.getAttribute("data-side"), "left");
	assert.ok(
		(card.textContent ?? "").includes("git.internal.example/team/svc!88"),
	);
	assert.ok(
		card.querySelectorAll(".ph-sensitive.ph-mask").length >= 4,
		"user-content fields inside PR hover card must carry USER_CONTENT_CLASS",
	);
});

test("CodeRequestRowHoverCard refuses non-http(s) URLs by rendering plain text without anchor or copy control", async () => {
	for (const unsafeUrl of [
		"javascript:alert(1)",
		"file:///etc/passwd",
		"data:text/html,<script>alert(1)</script>",
	]) {
		const unsafeRow = makeRow({
			url: unsafeUrl,
			link_only: true,
			summary: null,
			fetch_state: "ready",
		});
		renderInto(
			React.createElement(
				CodeRequestRowHoverCard,
				{
					row: unsafeRow,
					open: true,
				},
				React.createElement("button", { type: "button" }, "Unsafe PR"),
			),
		);
		const card = document.querySelector("[data-lo-floating]");
		assert.ok(card, `hover card must still mount for ${unsafeUrl}`);
		assert.equal(
			card.querySelectorAll("a").length,
			0,
			`must render zero <a> elements for unsafe scheme: ${unsafeUrl}`,
		);
		assert.equal(
			card.querySelectorAll("button").length,
			0,
			`must omit copy button for unsafe scheme: ${unsafeUrl}`,
		);
		assert.ok(
			(card.textContent ?? "").includes("damianvtran/local-operator-ui#2176"),
			"must still display plain-text identity for unsafe URL rows",
		);
		await unmountAll();
	}
});
