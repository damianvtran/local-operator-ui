/**
 * Subagent tab navigation inside the unified Right Canvas (`redesign-spec.md` §4.4).
 *
 *     node --test scripts/run-panel-navigation.test.mjs
 *
 * Replaces the retired `RunPanel` / `RunDetailsPanel` roster navigation suite:
 * subagents are now launched from `<OverviewCard>` directly into unified
 * Right Canvas tabs (`subagent:${childId}`) hosted by `RightCanvasSubagentBody`.
 *
 * Verifies against the shipped `RightCanvasSubagentBody` + `RunChildReader` in jsdom:
 *   1. Descending from a parent subagent (`job-audit`) to its child (`job-verify`)
 *      updates the lineage breadcrumb and exposes the parent crumb & up button;
 *   2. Stepping back up via the parent button or ancestor crumb navigates cleanly;
 *   3. Peer stepping (`Next subagent` / `Previous subagent`) walks siblings;
 *   4. Canvas ground (`data-glass-region="canvas"`, `bg-canvas`) is worn on live
 *      readers, and the unified canvas-store tab title syncs with the row label;
 *   5. A vanished / unopenable child renders the honest unavailable fallback
 *      (`data-right-canvas-subagent="unavailable"`) with a working Close tab button.
 */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const ROOT = resolve(import.meta.dirname, "..");

const bootstrap = new JSDOM("<!doctype html>", { url: "http://localhost/" });
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
globalThis.localStorage = bootstrap.window.localStorage;
globalThis.sessionStorage = bootstrap.window.sessionStorage;
const { createRoot } = await import("react-dom/client");
after(() => {
	bootstrap.window.close();
	for (const name of ["window", "document", "localStorage", "sessionStorage"]) {
		Reflect.deleteProperty(globalThis, name);
	}
});

const EXTERNAL = /^(react|react-dom|@tanstack\/react-query)(\/.*)?$/;
const BARE_SPECIFIER = /^[^./]/;
const CACHE = join(ROOT, "node_modules", ".cache", "run-panel-navigation");
const SOURCE = "src/renderer/src/features/chat/components/run-details";
const bundle = await build({
	stdin: {
		contents: `
			export { RightCanvasSubagentBody } from "./src/renderer/src/features/chat/components/canvas/right-canvas-subagent-body";
			export { useCanvasStore, createSubagentCanvasTab } from "./src/renderer/src/shared/store/canvas-store";
			export { deriveRunDetails } from "./${SOURCE}/run-detail-model";
			export * as fixtures from "./${SOURCE}/run-details.fixtures";
		`,
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	mainFields: ["module", "main"],
	conditions: ["import", "module", "default"],
	define: { "import.meta.env": "__viteEnv" },
	banner: {
		js: [
			'const __viteEnv = { VITE_LOCAL_OPERATOR_API_URL: "http://127.0.0.1:45999" };',
			'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
		].join("\n"),
	},
	plugins: [
		{
			name: "react-stays-out",
			setup(builder) {
				builder.onResolve({ filter: BARE_SPECIFIER }, (args) =>
					EXTERNAL.test(args.path) ? { path: args.path, external: true } : null,
				);
			},
		},
	],
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
		".ttf": "empty",
		".woff": "empty",
		".woff2": "empty",
		".eot": "empty",
	},
	alias: {
		"@assets": resolve(ROOT, "src/renderer/src/assets"),
		"@features": resolve(ROOT, "src/renderer/src/features"),
		"@renderer": resolve(ROOT, "src/renderer/src"),
		"@shared": resolve(ROOT, "src/renderer/src/shared"),
	},
	write: false,
});
mkdirSync(CACHE, { recursive: true });
const bundlePath = join(CACHE, "pane.mjs");
writeFileSync(bundlePath, bundle.outputFiles[0].text);
const {
	RightCanvasSubagentBody,
	useCanvasStore,
	createSubagentCanvasTab,
	deriveRunDetails,
	fixtures,
} = await import(pathToFileURL(bundlePath).href);
const { QueryClient, QueryClientProvider } = await import(
	"@tanstack/react-query"
);

const LINEAGE_BAR = "[data-right-canvas-subagent-lineage]";
const READER_HEADER = "[data-run-child-reader-header]";
const PARENT_BTN = 'button[aria-label="Back to parent"]';
const NEXT_BTN = 'button[aria-label="Next subagent"]';
const PREV_BTN = 'button[aria-label="Previous subagent"]';
const MEMBER = "job-audit";
const GRANDCHILD_ID = "job-verify";
const GRANDCHILD_LABEL = "Verify the totals";

const currentCrumb = (window) =>
	window.document.querySelector(`${LINEAGE_BAR} [aria-current="page"]`)
		?.textContent ?? null;

/** Count non-overlapping literal occurrences of `needle` inside `haystack`. */
const countLiteral = (haystack, needle) =>
	needle ? haystack.split(needle).length - 1 : 0;

/**
 * Extract all text inside `[data-right-canvas-subagent]` excluding the nested
 * `<section data-run-panel-child-subagents>` ("Subagents of <owner>") list,
 * so header label uniqueness can be verified independently of the child list.
 */
const textOutsideChildSubagents = (root) => {
	const clone = root.cloneNode(true);
	for (const section of clone.querySelectorAll(
		"[data-run-panel-child-subagents]",
	)) {
		section.remove();
	}
	return clone.textContent ?? "";
};

/**
 * Count top-level header bands carrying a bottom divider (`border-b`) directly
 * above the body/child-subagents section inside `[data-right-canvas-subagent]`.
 * Prevents regressions back to two stacked header bars.
 */
const countHeaderDividerBands = (root) => {
	const readerRoot = root.querySelector('div[tabindex="-1"]');
	const directLineageBars = [...root.children].filter(
		(el) => el !== readerRoot && el.className.includes("border-b"),
	);
	const readerHeaderBands = readerRoot
		? [...readerRoot.children].filter(
				(el) =>
					!el.hasAttribute("data-run-panel-child-subagents") &&
					el.className.includes("border-b"),
			)
		: [];
	return directLineageBars.length + readerHeaderBands.length;
};

async function mount(render) {
	const dom = new JSDOM("<!doctype html><div id='root'></div>", {
		url: "http://localhost/",
		pretendToBeVisual: true,
	});
	const { window } = dom;
	const originals = new Map();
	const shims = {
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		Event: window.Event,
		CustomEvent: window.CustomEvent,
		MouseEvent: window.MouseEvent,
		KeyboardEvent: window.KeyboardEvent,
		requestAnimationFrame: window.requestAnimationFrame.bind(window),
		cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
		getComputedStyle: window.getComputedStyle.bind(window),
		localStorage: window.localStorage,
		sessionStorage: window.sessionStorage,
		IS_REACT_ACT_ENVIRONMENT: true,
		matchMedia: (query) => ({
			matches: false,
			media: query,
			onchange: null,
			addListener() {},
			removeListener() {},
			addEventListener() {},
			removeEventListener() {},
			dispatchEvent: () => false,
		}),
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	};
	for (const [key, value] of Object.entries(shims)) {
		originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value,
		});
	}
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		value: shims.matchMedia,
	});
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { retry: false, gcTime: 0 },
		},
	});
	const root = createRoot(window.document.getElementById("root"));
	const api = {
		window,
		document: window.document,
		crumb: () => currentCrumb(window),
		click: async (selector) => {
			const target = window.document.querySelector(selector);
			assert.ok(target, `no element matched ${selector}`);
			act(() => {
				target.dispatchEvent(
					new window.MouseEvent("click", {
						bubbles: true,
						cancelable: true,
					}),
				);
			});
			await act(async () => {});
		},
		render: async (element) => {
			act(() => {
				root.render(
					React.createElement(QueryClientProvider, { client }, element),
				);
			});
			await act(async () => {});
		},
	};
	try {
		await render(api);
	} finally {
		act(() => root.unmount());
		await act(async () => {});
		client.clear();
		window.close();
		for (const [key, descriptor] of originals) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
}

const CONVERSATION_ID = "conv-subagent-nav";

const SubagentHarness = ({
	initialChildId = MEMBER,
	fixtureInput = fixtures.rosterMembers(),
	childrenOpenable = true,
	onCloseTab = () => undefined,
}) => {
	const details = React.useMemo(
		() => deriveRunDetails(fixtureInput),
		[fixtureInput],
	);
	const [childId, setChildId] = React.useState(initialChildId);
	return React.createElement(RightCanvasSubagentBody, {
		childId,
		conversationId: CONVERSATION_ID,
		details,
		sessionId: "a1b2c3d4e5f6",
		pulses: {},
		childrenOpenable,
		messagingEnabled: false,
		busyDefault: "queue",
		olderTransportDown: false,
		paneWidth: 520,
		previewPage: fixtures.childPage({ includeTool: true }),
		onOpenChild: (nextId) => setChildId(nextId),
		onCloseTab,
	});
};

test("descending to a nested child updates the lineage breadcrumb and returns to parent on back", async () => {
	await mount(async (api) => {
		useCanvasStore.setState({ conversations: {} });
		useCanvasStore
			.getState()
			.openCanvasTab(CONVERSATION_ID, createSubagentCanvasTab(MEMBER), {
				openCanvas: false,
			});
		await api.render(React.createElement(SubagentHarness));
		const memberLabel = api.crumb();
		assert.ok(memberLabel, "current subagent renders in lineage bar");

		// Canvas ground & live tab title sync
		const root = api.document.querySelector(
			`[data-right-canvas-subagent="${MEMBER}"]`,
		);
		assert.ok(root, "subagent root mounted");
		assert.equal(root.getAttribute("data-glass-region"), "canvas");
		assert.equal(root.classList.contains("bg-canvas"), true);
		assert.equal(
			useCanvasStore.getState().conversations[CONVERSATION_ID]?.tabs[0]?.title,
			memberLabel,
			"unified tab title syncs with the live subagent label",
		);

		// Descend into nested child via the lineage bar's child count button
		const childJump = [
			...api.document.querySelectorAll(`${LINEAGE_BAR} button`),
		].find((btn) => btn.textContent?.includes("1 child"));
		assert.ok(childJump, "nested child jump button is present");
		act(() => {
			childJump.dispatchEvent(
				new api.window.MouseEvent("click", { bubbles: true, cancelable: true }),
			);
		});
		await act(async () => {});

		assert.equal(api.crumb(), GRANDCHILD_LABEL);
		assert.ok(
			api.document.querySelector(
				`[data-right-canvas-subagent="${GRANDCHILD_ID}"]`,
			),
			"navigated to nested child reader",
		);

		// Return to parent via the parent back button
		await api.click(PARENT_BTN);
		assert.equal(api.crumb(), memberLabel);
	});
});

test("sibling peer stepper walks authoritative sibling order across top-level subagents", async () => {
	await mount(async (api) => {
		const crowded = fixtures.crowded();
		const details = deriveRunDetails(crowded);
		const first = details.subagents[0];
		const second = details.subagents[1];
		assert.ok(first && second, "crowded fixture has multiple siblings");
		await api.render(
			React.createElement(SubagentHarness, {
				initialChildId: first.id,
				fixtureInput: crowded,
			}),
		);
		assert.equal(api.crumb(), first.label);
		assert.equal(api.document.querySelector(PREV_BTN).disabled, true);
		await api.click(NEXT_BTN);
		assert.equal(api.crumb(), second.label);
		await api.click(PREV_BTN);
		assert.equal(api.crumb(), first.label);
	});
});

test("vanished or unopenable subagent renders honest fallback with working Close tab action", async () => {
	await mount(async (api) => {
		let closed = 0;
		await api.render(
			React.createElement(SubagentHarness, {
				initialChildId: "missing-child-id",
				onCloseTab: () => {
					closed += 1;
				},
			}),
		);
		const fallback = api.document.querySelector(
			'[data-right-canvas-subagent="unavailable"]',
		);
		assert.ok(fallback, "vanished child renders unavailable fallback");
		const closeBtn = fallback.querySelector("button");
		assert.ok(closeBtn, "fallback provides a Close tab button");
		act(() => {
			closeBtn.dispatchEvent(
				new api.window.MouseEvent("click", { bubbles: true, cancelable: true }),
			);
		});
		await act(async () => {});
		assert.equal(closed, 1, "Close tab button invokes onCloseTab");
	});
});

test("consolidated header renders row.label strictly once with a single divider across siblings (10/228), ancestors, and children", async () => {
	// Build a realistic 228-sibling run plus a 3-level nested lineage branch
	// (`Root` -> `Parent` -> `Nested leaf` + `Nested sibling` + `Nested child`).
	const base = fixtures.FIXTURE_NOW_MS / 1000;
	const makeJob = ({
		id,
		label,
		parentJobId,
		status = "running",
		role = "coder",
		startedAgo = 90,
		settledAgo,
	}) => ({
		id,
		type: "task",
		status,
		queued: false,
		label,
		agent: "core",
		agent_role: role,
		latest_details: { progress: "Inspecting layout floor" },
		error_text: "",
		result_text: "",
		session_id: `sess-${id}`,
		model_label: "claude-sonnet-4-5",
		context_window: 200_000,
		usage: { context_tokens: 48_000 },
		direct_cost: 0.14,
		start_time: base - startedAgo,
		settled_at: settledAgo === undefined ? null : base - settledAgo,
		...(parentJobId ? { parent_job_id: parentJobId } : {}),
	});

	const LONG_TITLE =
		"Coder — Team Bridge message edit H1 (feed parser/reader floor, dark, C1)";
	const siblingJobs = Array.from({ length: 228 }, (_, index) =>
		makeJob({
			id: `job-sib-${index + 1}`,
			label: index === 9 ? LONG_TITLE : `Worker #${index + 1}`,
			status: index === 9 ? "running" : "done",
			startedAgo: 600 - index,
			settledAgo: index === 9 ? undefined : 550 - index,
		}),
	);
	const nestedInput = {
		nowMs: fixtures.FIXTURE_NOW_MS,
		jobs: [
			...siblingJobs,
			makeJob({
				id: "job-nested-parent",
				label: "Review wave coordinator",
				parentJobId: "job-sib-10",
				status: "running",
				role: "reviewer",
			}),
			makeJob({
				id: "job-nested-leaf",
				label: "Verify RTL header alignment",
				parentJobId: "job-nested-parent",
				status: "done",
				role: "verifier",
				settledAgo: 12,
			}),
			makeJob({
				id: "job-nested-leaf-2",
				label: "Capture light theme frame",
				parentJobId: "job-nested-parent",
				status: "running",
				role: "designer",
			}),
			makeJob({
				id: "job-nested-great-grandchild",
				label: "Check narrow viewport floor",
				parentJobId: "job-nested-leaf",
				status: "done",
				role: "qa",
				settledAgo: 4,
			}),
		],
		todos: [],
	};

	await mount(async (api) => {
		// 1. Siblings (`10/228`) + children (`1 child`): header is ONE consolidated
		//    band; `LONG_TITLE` appears strictly once in header (and once outside
		//    `ChildSubagents`), with no ancestor `<nav>` on a top-level subagent.
		await api.render(
			React.createElement(SubagentHarness, {
				initialChildId: "job-sib-10",
				fixtureInput: nestedInput,
			}),
		);
		const topRoot = api.document.querySelector(
			'[data-right-canvas-subagent="job-sib-10"]',
		);
		assert.ok(topRoot, "top-level sibling subagent mounted");
		const topHeader = topRoot.querySelector(READER_HEADER);
		assert.ok(topHeader, "consolidated reader header mounted");
		assert.equal(
			topRoot.querySelectorAll(READER_HEADER).length,
			1,
			"strictly one header container",
		);
		assert.equal(
			topRoot.querySelectorAll(LINEAGE_BAR).length,
			1,
			"strictly one lineage header marker (merged into reader header)",
		);
		assert.equal(
			countHeaderDividerBands(topRoot),
			1,
			"strictly one header bottom divider band (no stacked dual-header)",
		);
		assert.equal(
			topHeader.querySelector("nav"),
			null,
			"top-level subagent renders no ancestor breadcrumb <nav>",
		);
		assert.equal(
			countLiteral(topHeader.textContent ?? "", LONG_TITLE),
			1,
			"subagent title appears strictly once inside the consolidated header",
		);
		assert.equal(
			countLiteral(textOutsideChildSubagents(topRoot), LONG_TITLE),
			1,
			"subagent title is never duplicated above ChildSubagents",
		);
		assert.ok(
			topHeader.textContent?.includes("10/228"),
			"sibling stepper displays 10/228 counter",
		);

		// Step to sibling 11/228 (which has no children) and verify `row.label`
		// appears strictly once across the ENTIRE `[data-right-canvas-subagent]`.
		await api.click(NEXT_BTN);
		const sib11Root = api.document.querySelector(
			'[data-right-canvas-subagent="job-sib-11"]',
		);
		assert.ok(sib11Root, "stepped to sibling 11/228");
		assert.ok(
			sib11Root.querySelector(READER_HEADER)?.textContent?.includes("11/228"),
			"sibling counter advanced to 11/228",
		);
		assert.equal(
			countLiteral(sib11Root.textContent ?? "", "Worker #11"),
			1,
			"childless sibling title appears strictly once inside [data-right-canvas-subagent]",
		);
		assert.equal(
			countHeaderDividerBands(sib11Root),
			1,
			"strictly one header divider band on childless sibling",
		);

		// Step back to 10/228 and descend two levels via the real child jump
		// button (`job-sib-10` -> `job-nested-parent` -> `job-nested-leaf`),
		// ending on a nested child with ancestors [Root, Parent], 2 siblings,
		// and 1 child of its own.
		await api.click(PREV_BTN);
		assert.equal(api.crumb(), LONG_TITLE);

		const clickChildJump = async (expectedLabel) => {
			const jump = [
				...api.document.querySelectorAll(`${READER_HEADER} button`),
			].find((btn) => btn.textContent?.includes(expectedLabel));
			assert.ok(jump, `header child jump button (${expectedLabel}) is present`);
			act(() => {
				jump.dispatchEvent(
					new api.window.MouseEvent("click", {
						bubbles: true,
						cancelable: true,
					}),
				);
			});
			await act(async () => {});
		};
		await clickChildJump("1 child");
		assert.ok(
			api.document.querySelector(
				'[data-right-canvas-subagent="job-nested-parent"]',
			),
			"descended into intermediate parent",
		);
		await clickChildJump("2 children");

		const nestedRoot = api.document.querySelector(
			'[data-right-canvas-subagent="job-nested-leaf"]',
		);
		assert.ok(nestedRoot, "nested child mounted");
		const nestedHeader = nestedRoot.querySelector(READER_HEADER);
		assert.ok(nestedHeader, "nested consolidated header mounted");
		assert.equal(
			countHeaderDividerBands(nestedRoot),
			1,
			"nested subagent with ancestors + siblings + children still has strictly one header divider band",
		);
		const nav = nestedHeader.querySelector("nav");
		assert.ok(nav, "nested subagent renders ancestor breadcrumb <nav>");
		assert.ok(
			nav.textContent?.includes(LONG_TITLE) &&
				nav.textContent?.includes("Review wave coordinator"),
			"ancestor breadcrumb trail includes Root / Parent",
		);
		assert.equal(
			nav.textContent?.includes("Verify RTL header alignment"),
			false,
			"current subagent label is NOT repeated in the ancestor breadcrumb trail",
		);
		assert.equal(
			countLiteral(
				textOutsideChildSubagents(nestedRoot),
				"Verify RTL header alignment",
			),
			1,
			"nested subagent title appears strictly once outside ChildSubagents",
		);
		assert.ok(
			nestedHeader.textContent?.includes("1/2"),
			"nested sibling stepper shows 1/2",
		);
		assert.ok(
			nestedHeader.textContent?.includes("1 child"),
			"nested header retains compact children jump button",
		);

		// Step to childless nested sibling (`job-nested-leaf-2`): ancestors > 0,
		// siblings > 1, children === 0 -> label appears strictly once across the
		// ENTIRE `[data-right-canvas-subagent]`.
		await api.click(NEXT_BTN);
		const leaf2Root = api.document.querySelector(
			'[data-right-canvas-subagent="job-nested-leaf-2"]',
		);
		assert.ok(leaf2Root, "stepped to nested sibling 2/2");
		assert.equal(
			countLiteral(leaf2Root.textContent ?? "", "Capture light theme frame"),
			1,
			"nested childless sibling label appears strictly once inside [data-right-canvas-subagent]",
		);
		assert.equal(
			countHeaderDividerBands(leaf2Root),
			1,
			"strictly one header divider band on nested childless sibling",
		);

		// Click root ancestor crumb directly to jump two levels up.
		const rootCrumb = [
			...leaf2Root.querySelectorAll(`${READER_HEADER} nav ol button`),
		].find((btn) => btn.textContent?.includes(LONG_TITLE));
		assert.ok(rootCrumb, "root ancestor button is clickable");
		act(() => {
			rootCrumb.dispatchEvent(
				new api.window.MouseEvent("click", { bubbles: true, cancelable: true }),
			);
		});
		await act(async () => {});
		assert.ok(
			api.document.querySelector('[data-right-canvas-subagent="job-sib-10"]'),
			"clicking root ancestor crumb navigates directly to root ancestor",
		);
	});
});
