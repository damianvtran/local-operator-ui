import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { transformSync } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
	Navigate,
	Route,
	createRoutesFromElements,
	matchRoutes,
} from "react-router-dom";

const root = "src/renderer/src/";
const read = (path) => readFileSync(root + path, "utf8");
const app = read("app.tsx");
const styles = read("styles/index.css");
const frameSource = read("shared/components/common/workspace-frame.tsx");
const require = createRequire(import.meta.url);

const ROUTE_PARAM = /:\w+/g;
const OUTLET_PLACEMENT =
	/<main\s+data-workspace-outlet=""[\s\S]*?className="panel-top-pad flex grow flex-col overflow-hidden"[\s\S]*?data-chrome-route-band=""[\s\S]*?<WorkspaceFrame\s+inset=\{outletWrapsRoute\}\s*>\s*\{routeBody\}\s*<\/WorkspaceFrame>\s*<\/main>/;
const INSET_MARKUP =
	/<div[^>]*data-workspace-frame-shell=""><div[^>]*data-workspace-frame="" data-glass-region="canvas-backing"><div data-fixture-body=""><\/div><\/div><\/div>/;
const FRAME_RULE = /\.workspace-frame\s*\{([^}]+)\}/;
const SHELL_RULE = /\.workspace-frame-shell\s*\{([^}]+)\}/;
const PERIMETER_RULE = /\.workspace-frame-shell::before\s*\{([^}]+)\}/;
const FRAME_SHELL_MARKER = /data-workspace-frame-shell=""/g;
const FRAME_IN_SHELL =
	/data-workspace-frame-shell=""[^>]*><div[^>]*data-workspace-frame=""/;
const SHELL_BACKING_OR_CONTAINMENT = /(?:background|overflow|position)[^:]*:/;
const PERIMETER_PATH = /clip-path: shape\(([\s\S]*)\);/;
const PERIMETER_ARC = /arc to [^,]+\s+of\s+var\(--workspace-frame-radius\)/g;
const RAW_SHELL_GLASS =
	/background-color: color-mix\(\s*in srgb,\s*var\(--lo-surface\) calc\(var\(--lo-glass-a-surface\) \* 100%\),\s*transparent\s*\)/;
const FRAME_GUTTER_INLINE = /margin-inline: var\(--workspace-frame-gutter\);/;
const FRAME_GUTTER_TOP =
	/margin-block-start: var\(--workspace-frame-block-start\);/;
const FRAME_GUTTER_BOTTOM =
	/margin-block-end: var\(--workspace-frame-block-end\);/;
const FRAME_RADIUS = /border-radius: var\(--workspace-frame-radius\);/;
const SPLIT_OUTLET_NO_PAD =
	/main\[data-workspace-outlet\]\[data-workspace-full-height\]\s*\{[^}]*padding-block-start: 0;/;
const SPLIT_CAPTION_OVERLAY =
	/main\[data-workspace-full-height\]\s*>\s*\[data-chrome-route-band\]\s*\{[^}]*position: absolute;[^}]*inset: 0 0 auto;/;
const SPLIT_SIDEBAR_PAD =
	/\[data-workspace-full-height\]\s+\[data-workspace-safe-content\]\s*\{[^}]*padding-block-start: var\(--workspace-safe-top\);/;
const SPLIT_INSET_PAD =
	/\[data-workspace-frame-full-height\]\s+\[data-workspace-safe-content\]\s*\{[^}]*padding-block-start: max\(\s*0px,\s*calc\(\s*var\(--workspace-safe-top, 0px\) -\s*var\(--workspace-frame-block-start, 0px\)\s*\)\s*\);/;
const SIDEBAR_PERIMETER_RULE =
	/html\[data-glass~="sidebar"\] \.workspace-frame-shell::before,\s*html\[data-glass~="sidebar"\] \[data-workspace-top-band\],\s*html\[data-glass~="sidebar"\]\s+main\[data-workspace-outlet\]:not\(\[data-workspace-full-height\]\)\s+> \[data-chrome-route-band\],\s*html\[data-glass~="sidebar"\] \[data-workspace-header\] \{([^}]+)\}/;
const FRAME_OVERFLOW = /overflow: clip;/;
const DECORATIVE_FRAME_STYLES =
	/(?:^|\s)(?:border(?:-color|-width|-style)?|box-shadow|outline|margin-top|padding[^:]*):/;
const SPLIT_PAINT_GUARD =
	/(?:^|,)\s*html\s+\[data-workspace-frame\]\[data-glass-region="canvas-backing"\]:has\(\s*>\s*\[data-glass-split\]\s*\):not\(:has\(\s*>\s*\[data-workspace-route-pending\]\s*\)\),\s*html\[data-glass\]\s+\[data-glass-split\]\s*\{\s*background-color: transparent;/m;

/** Compile the actual JSX with inert page leaves. This exercises React Router's
 * matcher without importing App's live IPC, feature hooks or Electron process. */
function compile(source, modules = {}) {
	const { code } = transformSync(source, {
		loader: "tsx",
		jsx: "automatic",
		format: "cjs",
	});
	// esbuild replaces module.exports with its CommonJS export facade.
	return new Function("require", "module", `${code}\nreturn module.exports;`)(
		(name) => modules[name] ?? require(name),
		{ exports: {} },
	);
}

// Each family enumerates all the patterns, not just its sidebar entry. This is
// an independent expectation, NOT a second production routing/placement table.
const inventory = [
	{ page: "ChatPage", paths: ["/chat", "/chat/:agentId"], handle: "chat" },
	{
		page: "AgentsPage",
		paths: ["/agents", "/agents/:agentId"],
		handle: "full-height",
	},
	{ page: "AgentHubPage", paths: ["/agent-hub"] },
	{ page: "AgentDetailsPage", paths: ["/agent-hub/:agentId"] },
	{ page: "SchedulesPage", paths: ["/schedules"] },
	{ page: "ProjectsPage", paths: ["/projects", "/projects/:projectId"] },
	{ page: "BrowserPage", paths: ["/browser"], handle: "chrome" },
	{
		page: "NotificationsPage",
		paths: ["/notifications", "/notifications/:notificationId"],
		gate: "notificationsState",
	},
	{
		page: "LibraryPage",
		paths: ["/library", "/library/assets/:assetId"],
		gate: "libraryState",
	},
	{
		page: "TeamBridgePage",
		paths: ["/team-bridge"],
		handle: "bridge",
		gate: "bridgeState",
	},
	{ page: "MeshPage", paths: ["/mesh"], gate: "meshState" },
];

const declarationsAt = app.indexOf(
	'const notificationsEnabled = notificationsState === "enabled";',
);
const useRoutesAt = app.indexOf(
	"const routeContent = useRoutes(routes, backgroundLocation);",
	declarationsAt,
);
assert.ok(declarationsAt >= 0 && useRoutesAt > declarationsAt);
const { resolve } = compile(`
	export function resolve(bindings, pathname) {
		const useMemo = (fn) => fn();
		const { Navigate, Route, createRoutesFromElements, matchRoutes,
			${inventory.map(({ page }) => page).join(", ")},
			${inventory.flatMap(({ gate }) => gate ?? []).join(", ")}
		} = bindings;
		${app.slice(declarationsAt, useRoutesAt)}
		return { routes, routeOwnsSidebar, routeHasOwnChromeRow, outletWrapsRoute, outletFullHeight, chatOwnsBody, browserOwnsBody };
	}
`);
const bindings = {
	Navigate,
	Route,
	createRoutesFromElements,
	matchRoutes,
	...Object.fromEntries(inventory.map(({ page }) => [page, page])),
	...Object.fromEntries(
		inventory.flatMap(({ gate }) => (gate ? [[gate, "enabled"]] : [])),
	),
};
const example = (path) => path.replace(ROUTE_PARAM, "fixture-id");
const settledRoute = (routes, url) => matchRoutes(routes, url)?.at(-1)?.route;

test("every desktop route pattern and redirect declares its actual frame placement", () => {
	const { routes } = resolve(bindings, "/chat");
	assert.deepEqual(
		routes.map(({ path }) => path).sort(),
		inventory
			.flatMap(({ paths }) => paths)
			.concat("/", "*")
			.sort(),
	);
	for (const { page, paths, handle } of inventory) {
		for (const path of paths) {
			const url = example(path);
			const mode = resolve(bindings, url);
			const route = settledRoute(mode.routes, url);
			assert.equal(route.path, path, url);
			assert.equal(route.element.type, page, url);
			assert.equal(route.handle, handle, url);
			assert.equal(mode.outletFullHeight, handle === "full-height", url);
			assert.equal(
				mode.outletWrapsRoute,
				handle !== "chat" && handle !== "chrome" && handle !== "full-height",
				url,
			);
			assert.equal(mode.routeOwnsSidebar, handle === "bridge", url);
			assert.equal(
				mode.routeHasOwnChromeRow,
				handle === "chat" || handle === "chrome",
				url,
			);
		}
	}
});

test("cold/disabled capability, aliases and unknown URLs all follow the Chat redirect", () => {
	function assertRedirect(url, caps, pattern = "*") {
		const {
			routes,
			routeOwnsSidebar,
			routeHasOwnChromeRow,
			outletWrapsRoute,
			chatOwnsBody,
			browserOwnsBody,
		} = resolve(caps, url);
		const route = settledRoute(routes, url);
		assert.equal(route.path, pattern, url);
		assert.equal(route.element.type, Navigate, url);
		assert.deepEqual(route.element.props, { to: "/chat", replace: true }, url);
		assert.equal(routeHasOwnChromeRow, true, url);
		assert.equal(routeOwnsSidebar, false, url);
		assert.equal(outletWrapsRoute, false, url);
	}
	assertRedirect("/", bindings, "/");
	for (const url of [
		"/not-a-route",
		"/team-bridge-old",
		"/chat/a/b",
		"/browser-old",
		"/library/assets",
		"/settings-old",
		// Settings is a dialog, not a route: the shell never routes `/settings`
		// (the URL bridge renders the background location instead), so the
		// table has no row for it and a direct match takes the catch-all.
		"/settings",
		"/plugins",
		"/agents/id/unknown",
	]) {
		assertRedirect(url, bindings);
	}
	for (const { gate, paths } of inventory) {
		if (!gate) continue;
		for (const state of ["unknown", "unpaired", "below-version"]) {
			for (const path of paths)
				assertRedirect(example(path), { ...bindings, [gate]: state });
		}
	}
});

test("App consumes the shell lane once without hosting a retired right icon rail", () => {
	assert.match(app, OUTLET_PLACEMENT);
	assert.match(
		app,
		/<ChatLayout\s+sidebar=\{<SidebarNavigation \/>\}\s+insetRouteBody\s+showDesktopNavigation/,
		"the workspace mounts titlebar navigation in the shell layout",
	);
	assert.doesNotMatch(
		app,
		/showChatRail/,
		"App must not pass the retired showChatRail prop",
	);
	const shell = read("shared/components/common/chat-layout.tsx");
	assert.doesNotMatch(
		shell,
		/PanelRailHostContext|data-panel-rail-host/,
		"ChatLayout must not mount a retired panel rail host",
	);
	assert.match(
		shell,
		/!insetRouteBody && <PanelEdge side="end" \/>/,
		"sidebar edge stays suppressed on inset routes while PaneSlot owns the FleetAskDrawer leading edge",
	);
	assert.match(shell, /<PaneSlot[\s\S]*?<FleetAskDrawer/);
});

const frameModule = compile(frameSource);
const { WorkspaceFrame, useWorkspaceClearance } = frameModule;
const adapterImports = {
	"@shared/components/common/workspace-frame": frameModule,
	"@shared/lib/utils": {
		cn: (...parts) => parts.filter(Boolean).join(" "),
	},
};
const { ChatWorkspace } = compile(
	read("features/chat/components/chat-workspace.tsx"),
	adapterImports,
);
const { BrowserWorkspaceBody, BrowserRoutePending } = compile(
	read("features/browser/components/browser-workspace.tsx"),
	adapterImports,
);
const pendingAt = app.indexOf("const routePending = (");
const returnAt = app.indexOf("\n\treturn (", pendingAt);
assert.ok(pendingAt >= 0 && returnAt > pendingAt);
const errorModule = compile(
	read("shared/components/common/error-boundary.tsx"),
	{
		"@shared/components/ui": { Button: "button" },
		"@shared/i18n/use-locale": { useI18nLocale: () => {} },
		"@shared/utils/env-utils": { isDevelopmentMode: () => false },
		"../../../../../i18n/messages": { t: (key) => key },
		"./error-boundary-log": { formatBoundaryError: (error) => error.message },
	},
);
const { ErrorBoundary, ErrorFallback } = errorModule;
const { Outlet } = compile(`
	import { Suspense } from "react";
	export function Outlet({mode, url, routeContent, WorkspaceFrame, ChatWorkspace, BrowserRoutePending, ErrorBoundary, ErrorFallback}) {
		const { routeOwnsSidebar, chatOwnsBody, browserOwnsBody, routeHasOwnChromeRow, outletWrapsRoute, outletFullHeight } = mode;
		const { pathname, search } = new URL(url, "https://fixture.invalid");
		const BackendStartupGate = () => null;
		const TeamBridgeEarlyColumn = () => <span data-test-early-back="" />;
		const Spinner = () => <span data-test-spinner="" />;
		const t = (key) => key;
		${app.slice(pendingAt, returnAt)}
		return (${app.match(OUTLET_PLACEMENT)[0]});
	}
`);

function FixtureBody() {
	return createElement("div", {
		"data-fixture-body": "",
		"data-shell-clearance": useWorkspaceClearance(),
	});
}

function SuspendedBody() {
	throw new Promise(() => {});
}

function outlet(url, child) {
	const mode = resolve(bindings, url);
	return createElement(Outlet, {
		mode,
		url,
		WorkspaceFrame,
		ChatWorkspace,
		BrowserRoutePending,
		ErrorBoundary,
		ErrorFallback,
		routeContent: child ?? settledFixture(mode),
	});
}

function settledFixture(mode) {
	const body = createElement(FixtureBody);
	if (mode.chatOwnsBody)
		return createElement(
			ChatWorkspace,
			{ header: createElement("div", { "data-workspace-header": "" }) },
			body,
		);
	if (mode.browserOwnsBody)
		return [
			createElement("div", { key: "chrome", "data-browser-route-chrome": "" }),
			createElement(
				BrowserWorkspaceBody,
				{ key: "body", isRoutePage: true },
				body,
			),
		];
	if (mode.outletFullHeight)
		return createElement(
			"div",
			{ "data-glass-split": "" },
			createElement("nav", {
				"data-glass-region": "page-sidebar",
				"data-workspace-safe-content": "",
			}),
			createElement(
				WorkspaceFrame,
				{ variant: "full-height" },
				createElement("div", { "data-workspace-safe-content": "" }, body),
			),
		);
	return body;
}

test("all 16 live patterns render exactly one effective body frame pending and settled", () => {
	const paths = inventory.flatMap(({ paths, handle }) =>
		paths.map((path) => [example(path), handle === "full-height"]),
	);
	assert.equal(paths.length, 16);
	for (const [url, fullHeight] of paths) {
		for (const pending of [true, false]) {
			const markup = renderToStaticMarkup(
				outlet(url, pending ? createElement(SuspendedBody) : undefined),
			);
			const frameCount = [...markup.matchAll(/data-workspace-frame=""/g)]
				.length;
			assert.equal(frameCount, 1, `${url} pending=${pending}: ${markup}`);
			assert.equal([...markup.matchAll(FRAME_SHELL_MARKER)].length, 1, url);
			assert.match(markup, FRAME_IN_SHELL);
			assert.equal(
				markup.includes('data-workspace-frame-full-height=""'),
				fullHeight,
				url,
			);
			assert.equal(
				markup.includes('data-workspace-full-height=""'),
				fullHeight,
				url,
			);
			assert.equal(
				markup.includes('data-workspace-split-inset=""'),
				fullHeight,
				url,
			);
			if (fullHeight) {
				assert.match(
					markup,
					/data-workspace-frame-shell="" data-workspace-frame-full-height=""><div[^>]*data-workspace-frame="" data-workspace-split-inset="" data-glass-region="canvas-content"/,
				);
			}
			if (fullHeight && !pending) {
				assert.match(
					markup,
					/data-glass-region="page-sidebar" data-workspace-safe-content=""><\/nav><div[^>]*data-workspace-frame-shell="" data-workspace-frame-full-height=""/,
				);
			}
			if (fullHeight && pending)
				assert.match(
					markup,
					/data-workspace-route-pending="" data-workspace-safe-content=""/,
				);
			assert.equal(
				markup.includes("data-workspace-route-pending"),
				pending,
				url,
			);
			if (!pending) assert.match(markup, /data-shell-clearance="true"/);
			if (url.startsWith("/chat")) {
				assert.match(
					markup,
					/data-workspace-header=""[^>]*><\/div><div[^>]*data-workspace-frame-shell=""><div[^>]*data-workspace-frame=""[^>]*data-glass-region="canvas-content"/,
				);
			}
			if (url === "/browser") {
				assert.match(
					markup,
					/data-browser-route-(?:pending-)?chrome=""[^>]*><\/div><div[^>]*data-workspace-frame-shell=""><div[^>]*data-workspace-frame=""[^>]*data-glass-region="pane"/,
				);
			}
			assert.equal(
				markup.includes("data-test-early-back"),
				url === "/team-bridge" && pending,
				url,
			);
		}
	}
});

test("chat notices reserve space above the transcript, never above its backdrop", async (t) => {
	// Render the real pane down through the overview host. The notice stack
	// changes height and sometimes disappears entirely. Its in-flow sibling
	// owns the transcript mask, but must never size or remount the backdrop.
	const pane = read("features/chat/components/chat-content.tsx");
	const slots = pane.slice(
		pane.lastIndexOf("<", pane.indexOf("ref={chatContainerRef}")),
		pane.indexOf(">", pane.indexOf("ref={overviewHostRef}")) + 1,
	);
	const { Notices } = compile(`
		const WorkspaceBackdrop = ({ target }) => <canvas data-target={target} />;
		export function Notices({ visible, emptyNewChatDraft }) {
			const chatContainerRef = null, overviewHostRef = null, overviewBalancedActive = false;
			const sessionId = "fixture", rightPaneDocked = false;
			const workspaceNotice = visible && <aside role="alert" />;
			const deviceNotice = visible && <i />, remoteRuns = visible && <i />;
			const ChatStatusStrip = () => visible ? <span /> : null;
			const BackendCompatibilityBanner = ChatStatusStrip, DelegatedCleanupNoticeBand = ChatStatusStrip;
			return (${slots}<section data-lo-canonical-transcript="" /></div></div>);
		}
	`);
	const dom = new JSDOM("<div id='test'></div>");
	const original = globalThis.window;
	const wasActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
	globalThis.IS_REACT_ACT_ENVIRONMENT = true;
	globalThis.window = dom.window;
	const container = dom.window.document.getElementById("test");
	const root = createRoot(container);
	t.after(async () => {
		await act(() => root.unmount());
		globalThis.IS_REACT_ACT_ENVIRONMENT = wasActEnvironment;
		globalThis.window = original;
		dom.window.close();
	});
	let previous;
	for (const [visible, emptyNewChatDraft] of [
		[false, true],
		[true, true],
		[true, false],
		[false, false],
	]) {
		await act(() =>
			root.render(createElement(Notices, { visible, emptyNewChatDraft })),
		);
		const surface = container.firstElementChild;
		const backdrop = surface.querySelector("canvas");
		assert.ok(
			backdrop,
			"the chat column owns the backdrop outside the transcript host",
		);
		assert.ok(
			backdrop.parentElement === surface,
			"the full chat column bounds the backdrop",
		);
		assert.ok(surface.classList.contains("relative"));
		assert.ok(surface.classList.contains("isolate"));
		if (previous) assert.ok(backdrop === previous);
		previous = backdrop;
		assert.equal(
			backdrop.dataset.target,
			emptyNewChatDraft ? "newChat" : "chat",
		);
		const body = surface.lastElementChild;
		assert.ok(
			body.hasAttribute("data-lo-chat-body"),
			"Arctic applies frost inside the chat body",
		);
		assert.ok(body.querySelector("[data-lo-canonical-transcript]"));
		assert.ok(body.classList.contains("flex-1"));
		const stack = body.previousElementSibling;
		assert.equal(stack.childElementCount, visible ? 3 : 0);
		assert.equal(stack.matches(":empty"), !visible);
		for (const token of ["py-2", "shrink-0", "empty:hidden"]) {
			assert.ok(stack.classList.contains(token), token);
		}
		assert.deepEqual(
			[...surface.children].map((el) => el.tagName),
			visible
				? ["CANVAS", "ASIDE", "I", "I", "DIV", "DIV"]
				: ["CANVAS", "DIV", "DIV"],
		);
	}
});

test("a split-frame error keeps Retry focused on rerender and resets on Retry or navigation", async (t) => {
	const dom = new JSDOM("<div id='test'></div>");
	t.mock.method(console, "error", () => {});
	const original = globalThis.window;
	globalThis.window = dom.window;
	const container = dom.window.document.getElementById("test");
	const root = createRoot(container, { onCaughtError: () => {} });
	try {
		const error = new Error("fixture render failure");
		let shouldThrow = true;
		function FailingRoute() {
			if (shouldThrow) throw error;
			return createElement("div", { "data-recovered-body": "" });
		}
		const renderSameRoute = () =>
			act(() =>
				root.render(outlet("/agents/saved", createElement(FailingRoute))),
			);
		await renderSameRoute();
		const frame = container.querySelector(
			"[data-workspace-frame-full-height] > [data-workspace-frame]",
		);
		const failure = frame?.querySelector(
			":scope > [data-workspace-route-error][data-workspace-safe-content]",
		);
		const retry = failure?.querySelector("button");
		assert.ok(retry);
		retry.focus();
		assert.equal(dom.window.document.activeElement, retry);

		// App recreates the inline fallback callback even when the URL and
		// latched error haven't changed. It must leave the focused node alone.
		await renderSameRoute();
		assert.equal(retry.isConnected, true, "rerender remounted Retry");
		assert.equal(dom.window.document.activeElement, retry);

		shouldThrow = false;
		await act(() => retry.click());
		assert.ok(container.querySelector("[data-recovered-body]"));
		assert.equal(container.querySelector("[data-workspace-route-error]"), null);

		shouldThrow = true;
		await renderSameRoute();
		assert.ok(container.querySelector("[data-workspace-route-error]"));
		await act(() => root.render(outlet("/agents")));
		const settledFrame = container.querySelector(
			"[data-workspace-frame-full-height] > [data-workspace-frame][data-workspace-split-inset]",
		);
		assert.ok(settledFrame);
		assert.ok(settledFrame.querySelector("[data-fixture-body]"));
		assert.equal(container.querySelector("[data-workspace-route-error]"), null);
	} finally {
		await act(() => root.unmount());
		globalThis.window = original;
		dom.window.close();
	}
});

test("compact PageHeader keeps one accessible h1 and does not wrap actions", () => {
	const { PageHeader } = compile(
		read("shared/components/common/page-header.tsx"),
	);
	const button = createElement("button", {
		type: "button",
		"aria-label": "Refresh",
	});
	const compact = renderToStaticMarkup(
		createElement(
			PageHeader,
			{ variant: "compact", title: "Projects" },
			button,
		),
	);
	assert.equal(
		compact,
		'<h1 class="sr-only">Projects</h1><button type="button" aria-label="Refresh"></button>',
	);
	const detail = renderToStaticMarkup(
		createElement(PageHeader, { title: "Saved agent", icon: "svg" }, button),
	);
	assert.match(detail, /<h1 class="[^"]*text-display[^"]*">Saved agent<\/h1>/);
});

test("production adapters use the exercised boundaries; embedded Browser stays unframed", () => {
	const chat = read("features/chat/components/chat-content.tsx");
	const chatPage = read("features/chat/components/chat-page.tsx");
	assert.match(
		chat,
		/<ChatWorkspace header=\{workspaceHeader\}>\s*\{paneRow\}/,
	);
	assert.equal(
		[...chatPage.matchAll(/<ChatWorkspace>\s*\{routeNotice\}/g)].length,
		2,
	);
	assert.match(chatPage, /workspaceNotice=\{\s*<>\s*\{routeNotice\}/);
	const browser = read("features/browser/components/browser-surface.tsx");
	assert.match(
		browser,
		/data-browser-route-chrome=[\s\S]*?\{isRoutePage && insetHeader\}[\s\S]*?<BrowserWorkspaceBody\s+isRoutePage=\{isRoutePage\}\s+dockRowRef=\{attachDockRow\}[\s\S]*?glassSurface=\{glassSurface\}[\s\S]*?header=\{isRoutePage \? undefined : insetHeader\}/,
	);
	assert.doesNotMatch(
		renderToStaticMarkup(
			createElement(
				BrowserWorkspaceBody,
				{ isRoutePage: false },
				createElement(FixtureBody),
			),
		),
		/data-workspace-frame|data-shell-clearance="true"/,
	);
	for (const path of [
		"features/team-bridge/team-bridge-page.tsx",
		"features/community/community-home.tsx",
	]) {
		const bridge = read(path);
		assert.match(
			bridge,
			/const clearanceReserved = useWorkspaceClearance\(\);/,
		);
		assert.match(
			bridge,
			/clearanceReserved \? "\[--panel-top-pad:0px\]" : "panel-flush"/,
		);
		assert.match(bridge, /!clearanceReserved && "panel-top-pad"/);
	}
});

test("WorkspaceFrame has an inert slot for routes that own their own body", () => {
	const child = createElement("div", { "data-fixture-body": "" });
	const inset = renderToStaticMarkup(
		createElement(WorkspaceFrame, null, child),
	);
	assert.match(inset, INSET_MARKUP);
	const legacy = renderToStaticMarkup(
		createElement(WorkspaceFrame, { inset: false }, child),
	);
	assert.equal(
		legacy,
		'<div class="contents"><div class="contents"><div data-fixture-body=""></div></div></div>',
	);
});

test("the inset contributes geometry and one ground, not a seam, scroll owner or split backing", () => {
	const rule = styles.match(FRAME_RULE)?.[1];
	assert.ok(rule);
	assert.match(rule, FRAME_GUTTER_INLINE);
	assert.match(rule, FRAME_GUTTER_TOP);
	assert.match(rule, FRAME_GUTTER_BOTTOM);
	assert.match(rule, FRAME_RADIUS);
	assert.match(rule, FRAME_OVERFLOW);
	assert.doesNotMatch(rule, DECORATIVE_FRAME_STYLES);
	assert.match(styles, SPLIT_PAINT_GUARD);
	assert.match(styles, SPLIT_OUTLET_NO_PAD);
	assert.match(styles, SPLIT_CAPTION_OVERLAY);
	assert.match(styles, SPLIT_SIDEBAR_PAD);
	assert.match(styles, SPLIT_INSET_PAD);
});

test("only the exposed frame perimeter carries the same raw shell glass as the top workspace header", () => {
	const shell = styles.match(SHELL_RULE)?.[1];
	const rim = styles.match(PERIMETER_RULE)?.[1];
	assert.ok(shell && rim, "the shell needs a distinct, clipped paint layer");
	assert.ok(shell.includes("--workspace-frame-gutter: 8px;"));
	assert.ok(shell.includes("--workspace-frame-block-start: 0px;"));
	assert.ok(
		shell.includes(
			"--workspace-frame-block-end: var(--workspace-frame-gutter);",
		),
	);
	assert.match(
		styles,
		/\[data-workspace-frame-full-height\]\s*\{\s*--workspace-frame-block-start: var\(--workspace-frame-gutter\);\s*--workspace-frame-block-end: var\(--workspace-frame-gutter\);/,
	);
	assert.ok(shell.includes("--workspace-frame-radius: 10px;"));
	assert.doesNotMatch(shell, SHELL_BACKING_OR_CONTAINMENT);
	assert.ok(rim.includes("background-color: var(--lo-surface);"));
	assert.ok(rim.includes("pointer-events: none;"));
	const path = rim.match(PERIMETER_PATH)?.[1];
	assert.ok(path, "unclipped chrome would paint behind the translucent body");
	assert.match(path, /evenodd from 0 0,/);
	assert.match(
		path,
		/move to var\(--gutter-and-radius\) var\(--workspace-frame-block-start\),/,
	);
	assert.equal([...path.matchAll(PERIMETER_ARC)].length, 4);
	const glass = styles.match(SIDEBAR_PERIMETER_RULE)?.[1];
	assert.ok(
		glass,
		"perimeter glass and workspace header must share their paint rule",
	);
	assert.match(glass, RAW_SHELL_GLASS);
});

test("scrollable inset inner areas wire scroll-driven edge fades without dimming sticky headers", () => {
	assert.match(
		styles,
		/\[data-lo-pane-edge-cues="bottom"\]\s*\{\s*animation-name: sidebar-bottom-cue;\s*animation-timeline: scroll\(self\);\s*animation-range: calc\(100% - 24px\) 100%;\s*\}/,
	);
	assert.match(
		styles,
		/\[data-lo-pane-edge-cues\]:has\(\[data-lo-pane-footer\],\s*\[data-lo-ask-actions\]\)\s*\{\s*mask-image: none;\s*\}/,
	);
	const fullFadeFiles = [
		"features/settings/components/settings-page.tsx",
		"features/settings/components/settings-sidebar.tsx",
		"features/agents/components/agents-page.tsx",
		"features/agents/components/agents-sidebar.tsx",
		"features/agents/components/agent-settings.tsx",
		"features/schedules/components/schedules-page.tsx",
		"features/agent-hub/agent-hub-page.tsx",
		"features/agent-hub/agent-details-page.tsx",
		"features/projects/components/projects-page.tsx",
		"features/library/components/library-page.tsx",
		"features/mesh/mesh-page.tsx",
		"features/mesh/mesh-list.tsx",
		"features/team-bridge/team-bridge-page.tsx",
	];
	for (const file of fullFadeFiles) {
		assert.match(
			read(file),
			/data-lo-pane-edge-cues(?:\s*=\s*""|\b)/,
			`${file} should wire data-lo-pane-edge-cues on its primary inner scroller`,
		);
	}
	const bottomFadeFiles = [
		"features/projects/components/project-list.tsx",
		"features/projects/components/project-board.tsx",
		"features/projects/components/project-timeline.tsx",
		"features/notifications/components/notifications-page.tsx",
		"features/team-bridge/team-bridge-approvals.tsx",
		"features/team-bridge/team-bridge-owner-audit.tsx",
	];
	for (const file of bottomFadeFiles) {
		assert.match(
			read(file),
			/data-lo-pane-edge-cues="bottom"/,
			`${file} has sticky top headers and must use bottom-only fade`,
		);
	}
	assert.match(
		read("features/notifications/components/notification-detail.tsx"),
		/data-lo-pane-edge-cues=\{narrow \? "bottom" : ""\}/,
		"notification-detail must switch to bottom-only fade only when narrow sticky header is active",
	);
});

test("the settings dialog's states render inside its frame, with no route frame or extra slab", () => {
	/*
	 * Settings left the route table: it is a dialog over the current view. Its
	 * loading, error and empty states render in the dialog's content column
	 * through `renderFrame` (rail + close button in every state), so none of
	 * them may wrap itself in the route-era `WorkspaceFrame` or paint its own
	 * `bg-canvas` (the dialog plate is the canvas).
	 */
	const settings = read("features/settings/components/settings-page.tsx");
	assert.doesNotMatch(settings, /WorkspaceFrame/);
	const guards = [
		{
			name: "configError",
			start: "if (configError) {",
			end: "if (isLoading) {",
		},
		{ name: "isLoading", start: "if (isLoading) {", end: "if (!config) {" },
		{ name: "!config", start: "if (!config) {", end: "data-settings-content" },
	];
	for (const { name, start, end } of guards) {
		const from = settings.indexOf(start);
		const to = settings.indexOf(end, from);
		assert.ok(
			from >= 0 && to > from,
			`missing ${name} branch in settings-page`,
		);
		const branch = settings.slice(from, to);
		assert.match(
			branch,
			/return renderFrame\(/,
			`${name} must render through renderFrame`,
		);
		assert.doesNotMatch(
			branch,
			/\bbg-canvas\b/,
			`${name} must not paint its own bg-canvas`,
		);
	}
});
