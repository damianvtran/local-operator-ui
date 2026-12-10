import assert from "node:assert/strict";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import * as XLSX from "xlsx";

const req = createRequire(`${process.cwd()}/package.json`);
const React = req("react");
const { act } = React;

const dom = new JSDOM(
	'<!doctype html><html><body><div id="root"></div></body></html>',
	{
		url: "http://fixture.invalid",
	},
);
for (const key of [
	"window",
	"document",
	"HTMLElement",
	"Event",
	"MouseEvent",
	"KeyboardEvent",
	"Node",
	"Element",
	"Text",
]) {
	if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
if (dom.window.HTMLCanvasElement) {
	dom.window.HTMLCanvasElement.prototype.toDataURL = () =>
		"data:image/webp;base64,AA==";
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = req("react-dom/client");

const STUBS =
	/sound-player$|wysiwyg-markdown-editor$|read-only-canvas-text$|file-freshness$|use-library-queries$|library-download$|library-glyph$|library-media-lightbox$|pptx-viewer$|pptx-browser$|shared\/components\/ui$|shared\/i18n$|use-locale$|toast-manager$/;
const ALL = /.*/;

const bundle = await build({
	stdin: {
		contents: `
			export { LibraryViewer, excelColumnName } from "./src/renderer/src/features/library/components/library-viewers";
			export { PptxViewer, buildThumbnailOrder } from "./src/renderer/src/features/library/components/pptx-viewer";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
	external: [
		"react",
		"react/*",
		"react-dom",
		"react-dom/*",
		"lucide-react",
		"xlsx",
		"react-markdown",
		"remark-gfm",
	],
	jsx: "automatic",
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	loader: { ".css": "empty" },
	plugins: [
		{
			name: "library-viewers-test-stubs",
			setup(b) {
				b.onResolve({ filter: STUBS }, (args) => {
					if (args.importer.endsWith("<stdin>")) return null;
					return { path: args.path, namespace: "stub" };
				});
				b.onLoad({ filter: ALL, namespace: "stub" }, ({ path }) => {
					let contents = "export {};";
					if (path.endsWith("shared/components/ui")) {
						contents = `
							import React from "react";
							export const Button = ({ variant, size, ...props }) => <button type="button" {...props} />;
							export const Progress = ({ value }) => <div data-progress={value} />;
						`;
					} else if (path.endsWith("shared/i18n")) {
						contents =
							"export const t = (key, params) => params ? `${key}:${JSON.stringify(params)}` : key; export const formatByteQuantity = (n) => `${n} B`; export const formatDate = (d) => String(d);";
					} else if (path.endsWith("use-locale")) {
						contents = 'export const useI18nLocale = () => "en";';
					} else if (path.endsWith("toast-manager")) {
						contents = "export const showErrorToast = () => {};";
					} else if (path.endsWith("sound-player")) {
						contents = "export const SoundPlayer = () => null;";
					} else if (path.endsWith("wysiwyg-markdown-editor")) {
						contents = `
							import React from "react";
							export const WysiwygMarkdownEditor = ({ document, measure, surface }) => (
								<div data-mock-wysiwyg="" data-measure={measure} data-surface={surface} data-title={document.title} />
							);
						`;
					} else if (path.endsWith("read-only-canvas-text")) {
						contents = `
							import React from "react";
							export const ReadOnlyCanvasText = ({ text, fileName, privateContent, searchable }) => (
								<div
									data-mock-code-viewer=""
									data-file={fileName}
									data-private={String(Boolean(privateContent))}
									data-searchable={String(Boolean(searchable))}
								>
									{text}
								</div>
							);
						`;
					} else if (path.endsWith("file-freshness")) {
						contents =
							"export const probeLocalFile = async () => ({ exists: true, isFile: true, mtimeMs: 1234 });";
					} else if (path.endsWith("use-library-queries")) {
						contents = `
							export const useLibraryBytes = () => globalThis.__viewerTestBytes ?? { bytes: null, mimeType: "", error: null, loading: false };
							export const useLibraryWaveform = () => null;
							export const useObjectUrl = () => null;
						`;
					} else if (path.endsWith("library-download")) {
						contents = "export const saveAssetCopy = async () => {};";
					} else if (path.endsWith("library-glyph")) {
						contents = "export const KindGlyph = () => null;";
					} else if (path.endsWith("library-media-lightbox")) {
						contents = "export const LibraryMediaLightbox = () => null;";
					} else if (path.endsWith("pptx-viewer")) {
						contents =
							"export const PptxViewer = () => <div data-mock-pptx='' />;";
					} else if (path === "pptx-browser") {
						contents = `
							export class PptxRenderer {
								constructor() {
									this.impl = globalThis.__createMockPptxRenderer();
								}
								get slideCount() { return this.impl.slideCount; }
								load(bytes, onProgress) { return this.impl.load(bytes, onProgress); }
								renderSlide(index, canvas, width) { return this.impl.renderSlide(index, canvas, width); }
								extractSlide(index) { return this.impl.extractSlide(index); }
								destroy() { return this.impl.destroy(); }
							}
						`;
					}
					return { contents, loader: "tsx", resolveDir: process.cwd() };
				});
			},
		},
	],
});

const code = bundle.outputFiles[0].text
	.replaceAll(
		'from "react"',
		`from ${JSON.stringify(`file://${req.resolve("react")}`)}`,
	)
	.replaceAll(
		'from "react/jsx-runtime"',
		`from ${JSON.stringify(`file://${req.resolve("react/jsx-runtime")}`)}`,
	)
	.replaceAll(
		'from "lucide-react"',
		`from ${JSON.stringify(`file://${req.resolve("lucide-react")}`)}`,
	)
	.replaceAll(
		'from "xlsx"',
		`from ${JSON.stringify(`file://${req.resolve("xlsx")}`)}`,
	)
	.replaceAll(
		'from "react-markdown"',
		`from ${JSON.stringify(`file://${req.resolve("react-markdown")}`)}`,
	)
	.replaceAll(
		'from "remark-gfm"',
		`from ${JSON.stringify(`file://${req.resolve("remark-gfm")}`)}`,
	);

const tmpBundle = join(tmpdir(), `library-viewers-test-${process.pid}.mjs`);
writeFileSync(tmpBundle, code, "utf8");
const { LibraryViewer, PptxViewer, excelColumnName, buildThumbnailOrder } =
	await import(pathToFileURL(tmpBundle).href);

after(() => {
	try {
		unlinkSync(tmpBundle);
	} catch {}
	dom.window.close();
});

function makeAsset(overrides) {
	return {
		id: "la_test_1",
		ref: {
			type: "digest",
			path: null,
			display_path: null,
			digest: "abc123",
			content_type: "text/plain",
		},
		name: "sample",
		derived_name: "sample.txt",
		description: "",
		kind: "text",
		category: "document",
		origin: "written",
		origin_group: "created",
		origins: ["written"],
		tags: [],
		primary_tag: null,
		size_bytes: 128,
		width: null,
		height: null,
		duration_s: null,
		created_at: 1,
		modified_at: 1,
		last_seen_at: 1,
		exists: true,
		highlighted: false,
		highlight_why: null,
		occurrences: [],
		session_count: 1,
		chat: null,
		preview: { state: "ready", mime_type: "text/plain", pages: null },
		organized: null,
		locked: false,
		favorite: false,
		archived: false,
		...overrides,
	};
}

async function mountViewer(props) {
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(React.createElement(LibraryViewer, props));
	});
	return {
		host,
		rerender: async (nextProps) => {
			await act(async () => {
				root.render(React.createElement(LibraryViewer, nextProps));
			});
		},
		unmount: async () => {
			await act(async () => root.unmount());
			host.remove();
		},
	};
}

test("excelColumnName produces bijective base-26 labels beyond column Z", () => {
	assert.equal(excelColumnName(0), "A");
	assert.equal(excelColumnName(25), "Z");
	assert.equal(excelColumnName(26), "AA");
	assert.equal(excelColumnName(27), "AB");
	assert.equal(excelColumnName(51), "AZ");
	assert.equal(excelColumnName(52), "BA");
	assert.equal(excelColumnName(701), "ZZ");
	assert.equal(excelColumnName(702), "AAA");
});

test("buildThumbnailOrder radiates outward from the active slide", () => {
	assert.deepEqual(buildThumbnailOrder(6, 2), [2, 3, 1, 4, 0, 5]);
	assert.deepEqual(buildThumbnailOrder(4, 0), [0, 1, 2, 3]);
	assert.deepEqual(buildThumbnailOrder(3, 2), [2, 1, 0]);
	assert.deepEqual(buildThumbnailOrder(0, 0), []);
});

test("read-only markdown uses .lo-markdown (not .prose-lo) with privacy class", async () => {
	globalThis.__viewerTestBytes = {
		bytes: new TextEncoder().encode("# Read-only heading\n\nBody copy.\n"),
		mimeType: "text/markdown",
		error: null,
		loading: false,
	};
	const asset = makeAsset({
		kind: "markdown",
		derived_name: "notes.md",
		name: "Notes",
	});
	const { host, unmount } = await mountViewer({ asset, expanded: false });
	try {
		assert.equal(
			host.querySelector(".prose-lo"),
			null,
			"legacy .prose-lo is gone",
		);
		const prose = host.querySelector(".lo-markdown");
		assert.ok(prose, "renders real .lo-markdown editorial prose");
		assert.ok(prose.className.includes("ph-sensitive"));
		assert.equal(prose.querySelector("h1")?.textContent, "Read-only heading");
	} finally {
		await unmount();
	}
});

test("editable local markdown blends directly via WysiwygMarkdownEditor surface=transparent", async () => {
	const raw = new TextEncoder().encode("# Local note\n");
	window.api = {
		readFileBytes: async () => ({ success: true, data: raw }),
	};
	const asset = makeAsset({
		kind: "markdown",
		derived_name: "local.md",
		name: "Local",
		ref: {
			type: "path",
			path: "/tmp/local.md",
			display_path: "~/local.md",
			digest: null,
			content_type: "text/markdown",
		},
	});
	const { host, unmount } = await mountViewer({
		asset,
		expanded: false,
		mtimeMs: 5000,
	});
	try {
		const editor = host.querySelector("[data-mock-wysiwyg]");
		assert.ok(editor, "mounts shared WysiwygMarkdownEditor");
		assert.equal(editor.getAttribute("data-surface"), "transparent");
		assert.equal(editor.getAttribute("data-measure"), "reading");
		assert.equal(
			host.textContent.includes("ui.library.preview.breadcrumb"),
			false,
			"redundant breadcrumb header is removed",
		);
		assert.equal(
			host.querySelector(".bg-sunken"),
			null,
			"no outer bg-sunken double-box wrapper",
		);
	} finally {
		window.api = undefined;
		await unmount();
	}
});

test("code viewer uses ReadOnlyCanvasText with syntax highlighting and search", async () => {
	globalThis.__viewerTestBytes = {
		bytes: new TextEncoder().encode("export const answer = 42;\n"),
		mimeType: "text/typescript",
		error: null,
		loading: false,
	};
	const asset = makeAsset({
		kind: "code",
		derived_name: "answer.ts",
		name: "answer.ts",
	});
	const { host, unmount } = await mountViewer({ asset, expanded: false });
	try {
		const viewer = host.querySelector("[data-mock-code-viewer]");
		assert.ok(viewer, "mounts ReadOnlyCanvasText for code assets");
		assert.equal(viewer.getAttribute("data-file"), "answer.ts");
		assert.equal(viewer.getAttribute("data-private"), "true");
		assert.equal(viewer.getAttribute("data-searchable"), "true");
		assert.equal(host.querySelector("pre"), null);
	} finally {
		await unmount();
	}
});

const TASK_LIST_CSS_REGEX =
	/\.lo-markdown\s+ul\.contains-task-list\s*\{[^}]*list-style:\s*none[^}]*padding-inline-start:\s*0/s;

test("markdown.css suppresses list bullets on .lo-markdown ul.contains-task-list", () => {
	const css = readFileSync(
		"src/renderer/src/features/chat/components/markdown.css",
		"utf8",
	);
	assert.match(css, TASK_LIST_CSS_REGEX);
});

test("spreadsheet viewer supports multi-sheet tabs, AA+ headers, roving keyboard nav, reload stability, and error safety", async () => {
	const makeWorkbookBytes = (summaryTitle) => {
		const wb = XLSX.utils.book_new();
		const wideHeader = Array.from({ length: 30 }, (_, i) =>
			i === 0 ? summaryTitle : `Col ${i + 1}`,
		);
		const wideRow = Array.from({ length: 30 }, (_, i) => `Val ${i + 1}`);
		const sheet1 = XLSX.utils.aoa_to_sheet([wideHeader, wideRow]);
		const sheet2 = XLSX.utils.aoa_to_sheet([
			["Region", "Total"],
			["North", "1200"],
		]);
		XLSX.utils.book_append_sheet(wb, sheet1, "Summary");
		XLSX.utils.book_append_sheet(wb, sheet2, "Breakdown");
		return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }));
	};

	const bytesV1 = makeWorkbookBytes("Col 1");
	globalThis.__viewerTestBytes = {
		bytes: bytesV1,
		mimeType:
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		error: null,
		loading: false,
	};
	const asset = makeAsset({
		id: "la_sheet_1",
		kind: "spreadsheet",
		derived_name: "q1.xlsx",
		name: "Q1 Report",
	});
	const { host, rerender, unmount } = await mountViewer({
		asset,
		expanded: true,
		revision: 0,
	});
	try {
		const tablist = host.querySelector('[role="tablist"]');
		const tabs = host.querySelectorAll('[role="tab"]');
		const panel = host.querySelector('[role="tabpanel"]');
		assert.ok(tablist);
		assert.ok(panel);
		assert.equal(panel.getAttribute("data-lo-pane-edge-cues"), "bottom");
		assert.equal(tabs.length, 2, "renders tabs for both sheets");
		assert.equal(tabs[0].textContent, "Summary");
		assert.equal(tabs[0].getAttribute("aria-selected"), "true");
		assert.equal(tabs[0].getAttribute("tabindex"), "0");
		assert.ok(
			tabs[0].className.includes("bg-elevated"),
			"active tab uses bg-elevated for contrast on bg-sunken",
		);
		assert.equal(tabs[1].textContent, "Breakdown");
		assert.equal(tabs[1].getAttribute("aria-selected"), "false");
		assert.equal(tabs[1].getAttribute("tabindex"), "-1");
		assert.equal(panel.getAttribute("aria-labelledby"), tabs[0].id);

		const headers = [...host.querySelectorAll("thead th")].map(
			(th) => th.textContent,
		);
		assert.equal(headers[0], "#");
		assert.equal(headers[1], "A");
		assert.equal(headers[26], "Z");
		assert.equal(headers[27], "AA");
		assert.equal(headers[30], "AD");

		// Keyboard ArrowRight switches sheet and moves focus + roving tabIndex.
		await act(async () => {
			tablist.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "ArrowRight",
					bubbles: true,
				}),
			);
		});
		assert.equal(tabs[1].getAttribute("aria-selected"), "true");
		assert.equal(tabs[1].getAttribute("tabindex"), "0");
		assert.equal(tabs[0].getAttribute("tabindex"), "-1");
		assert.equal(document.activeElement, tabs[1]);
		assert.ok(host.textContent.includes("North"));
		assert.ok(host.textContent.includes("1200"));

		// Same-asset live reload preserves the reader's selected tab.
		globalThis.__viewerTestBytes = {
			bytes: makeWorkbookBytes("Col 1 Reloaded"),
			mimeType:
				"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
			error: null,
			loading: false,
		};
		await rerender({ asset, expanded: true, revision: 1 });
		const tabsAfterReload = host.querySelectorAll('[role="tab"]');
		assert.equal(
			tabsAfterReload[1].getAttribute("aria-selected"),
			"true",
			"same-asset reload preserves selected sheet tab",
		);

		// Switching to a different asset resets cleanly to Sheet 0.
		const otherAsset = makeAsset({
			id: "la_sheet_2",
			kind: "spreadsheet",
			derived_name: "q2.xlsx",
			name: "Q2 Report",
		});
		await rerender({ asset: otherAsset, expanded: true, revision: 0 });
		const tabsAfterSwitch = host.querySelectorAll('[role="tab"]');
		assert.equal(
			tabsAfterSwitch[0].getAttribute("aria-selected"),
			"true",
			"switching asset starts cleanly on Sheet 0",
		);

		// Malformed sheet that throws inside XLSX.utils.sheet_to_json renders Failure.
		const originalSheetToJson = XLSX.utils.sheet_to_json;
		XLSX.utils.sheet_to_json = () => {
			throw new Error("corrupt sheet");
		};
		try {
			const brokenAsset = makeAsset({
				id: "la_sheet_broken",
				kind: "spreadsheet",
				derived_name: "broken.xlsx",
				name: "Broken",
			});
			await rerender({ asset: brokenAsset, expanded: true, revision: 0 });
			assert.ok(
				host.textContent.includes("ui.library.preview.sheet_unreadable"),
				"renders sheet_unreadable failure instead of crashing",
			);
		} finally {
			XLSX.utils.sheet_to_json = originalSheetToJson;
		}
	} finally {
		await unmount();
	}
});

test("PptxViewer serializes renders and never orphans thumbnails on mid-batch slide change or deck switch", async () => {
	let activeRenders = 0;
	let maxConcurrentRenders = 0;
	const deferredByDeck = [];

	globalThis.__createMockPptxRenderer = () => {
		const pending = [];
		let destroyed = false;
		deferredByDeck.push({ pending });
		return {
			slideCount: 3,
			load: async () => {},
			extractSlide: async () => ({ textShapes: [] }),
			renderSlide: (index, _canvas, width) => {
				activeRenders += 1;
				maxConcurrentRenders = Math.max(maxConcurrentRenders, activeRenders);
				return new Promise((resolve, reject) => {
					const finish = () => {
						activeRenders -= 1;
						resolve();
					};
					const fail = (err) => {
						activeRenders -= 1;
						reject(err);
					};
					if (destroyed) {
						fail(new Error("destroyed"));
						return;
					}
					pending.push({ index, width, resolve: finish, reject: fail });
				});
			},
			destroy: () => {
				destroyed = true;
				for (const item of pending.splice(0)) {
					item.reject(new Error("destroyed"));
				}
			},
		};
	};

	const flushAll = async (deck) => {
		for (let step = 0; step < 20; step += 1) {
			await act(async () => {
				await new Promise((r) => setTimeout(r, 25));
				while (deck.pending.length > 0) {
					deck.pending.shift().resolve();
				}
			});
		}
	};

	const origGetRect = dom.window.HTMLElement.prototype.getBoundingClientRect;
	dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({
		top: 0,
		left: 0,
		right: 800,
		bottom: 600,
		width: 800,
		height: 600,
		x: 0,
		y: 0,
		toJSON: () => ({}),
	});
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	const assetA = makeAsset({ id: "pptx_a", kind: "presentation" });
	const bytesA = new Uint8Array([1, 2, 3]);
	const bytesB = new Uint8Array([4, 5, 6]);

	try {
		await act(async () => {
			root.render(
				React.createElement(PptxViewer, { asset: assetA, bytes: bytesA }),
			);
		});
		const deckA = deferredByDeck[0];
		// Resolve main slide 0, wait for idle thumbnail batch to start slide 0, resolve slide 0,
		// then switch active slide to slide 2 while slide 1 thumbnail is still in flight.
		await act(async () => {
			await new Promise((r) => setTimeout(r, 25));
			// Resolve primary slide 0 render
			while (deckA.pending.length > 0 && deckA.pending[0].width > 160) {
				deckA.pending.shift().resolve();
			}
		});
		await act(async () => {
			await new Promise((r) => setTimeout(r, 25));
			// Resolve thumbnail 0 only
			if (deckA.pending.length > 0) deckA.pending.shift().resolve();
		});
		await act(async () => {
			await new Promise((r) => setTimeout(r, 10));
			const slideButtons = host.querySelectorAll("button[aria-pressed]");
			slideButtons[2]?.click();
		});
		await flushAll(deckA);

		const imgsA = [...host.querySelectorAll("button[aria-pressed] img")];
		assert.equal(
			imgsA.length,
			3,
			"all 3 thumbnails populate after mid-batch slide change (none orphaned)",
		);
		assert.equal(
			maxConcurrentRenders,
			1,
			"renderSlide calls stay strictly serialized (no main/thumbnail contention)",
		);

		// Also verify deck-switch cancellation while Deck B's thumbnail 0 is in flight:
		// Deck B starts rendering thumbnail 0, then we switch to Deck C so Deck B's
		// destroy() rejects into catch without poisoning Deck C's renderedThumbsRef.
		const assetB = makeAsset({ id: "pptx_b", kind: "presentation" });
		await act(async () => {
			root.render(
				React.createElement(PptxViewer, { asset: assetB, bytes: bytesB }),
			);
		});
		const deckB = deferredByDeck[1];
		await act(async () => {
			await new Promise((r) => setTimeout(r, 25));
			while (deckB.pending.length > 0 && deckB.pending[0].width > 160) {
				deckB.pending.shift().resolve();
			}
		});
		await act(async () => {
			await new Promise((r) => setTimeout(r, 25));
			// Leave deckB's thumbnail 0 pending when switching to Deck C!
		});
		const assetC = makeAsset({ id: "pptx_c", kind: "presentation" });
		const bytesC = new Uint8Array([7, 8, 9]);
		await act(async () => {
			root.render(
				React.createElement(PptxViewer, { asset: assetC, bytes: bytesC }),
			);
		});
		const deckC = deferredByDeck[2];
		await flushAll(deckC);
		const imgsC = [...host.querySelectorAll("button[aria-pressed] img")];
		assert.equal(
			imgsC.length,
			3,
			"switching decks mid-thumbnail populates all 3 thumbnails cleanly without poisoned cache",
		);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		dom.window.HTMLElement.prototype.getBoundingClientRect = origGetRect;
		globalThis.__createMockPptxRenderer = undefined;
	}
});
