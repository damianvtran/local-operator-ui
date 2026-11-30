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
			'export { CodeRequestPill, resolveCodeRequestPill, codeRequestPillState } from "./src/renderer/src/features/code-review/components/code-request-pill";',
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
	CodeRequestPill,
	MarkdownRenderer,
	StreamingMarkdown,
	TeamBridgeMarkdown,
	ProjectMarkdown,
	indexCodeRequestRows,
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
		await new Promise((resolveTick) => setTimeout(resolveTick, 0));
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

test("parseCodeRequestUrl gates GHES, Gitea, Bitbucket, Azure and Gerrit on knownRows", () => {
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
			key: "codeberg.org/alice/tool#7",
			url: "https://codeberg.org/alice/tool/pulls/7",
			forge: "gitea",
			host: "codeberg.org",
			project: "alice/tool",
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
			"https://codeberg.org/alice/tool/pulls/7",
			"gitea",
			"codeberg.org/alice/tool#7",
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
});

test("lookupCodeRequestRow resolves www.github.com against github.com ledger rows", () => {
	const baseRow = makeRow();
	const map = indexCodeRequestRows([baseRow]);
	const wwwParsed = parseCodeRequestUrl(
		"https://www.github.com/damianvtran/local-operator-ui/pull/2176",
	);
	assert.ok(wwwParsed);
	assert.equal(lookupCodeRequestRow(wwwParsed, map), baseRow);

	// Explicit www.github.com key takes precedence when both exist.
	const wwwRow = makeRow({
		key: "www.github.com/damianvtran/local-operator-ui#2176",
		host: "www.github.com",
	});
	const both = new Map([
		[baseRow.key, baseRow],
		[wwwRow.key, wwwRow],
	]);
	assert.equal(lookupCodeRequestRow(wwwParsed, both), wwwRow);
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

test("TeamBridgeMarkdown and ProjectMarkdown collapse canonical links while keeping hold proofs literal", () => {
	const md =
		"Review https://github.com/damianvtran/local-operator-ui/pull/2176";
	const bridge = renderInto(React.createElement(TeamBridgeMarkdown, null, md));
	assert.equal(
		bridge.querySelectorAll("a[data-lo-code-request-pill]").length,
		1,
	);

	const proof = renderInto(
		React.createElement(TeamBridgeMarkdown, { showDestinations: true }, md),
	);
	assert.equal(
		proof.querySelectorAll("a[data-lo-code-request-pill]").length,
		0,
	);

	const project = renderInto(React.createElement(ProjectMarkdown, null, md));
	assert.equal(
		project.querySelectorAll("a[data-lo-code-request-pill]").length,
		1,
	);
});
