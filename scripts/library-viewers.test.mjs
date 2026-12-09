import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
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
	"Node",
	"Element",
	"Text",
]) {
	if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = req("react-dom/client");

const STUBS =
	/sound-player$|wysiwyg-markdown-editor$|read-only-canvas-text$|file-freshness$|use-library-queries$|library-download$|library-glyph$|library-media-lightbox$|pptx-viewer$|shared\/components\/ui$|shared\/i18n$|use-locale$|toast-manager$/;
const ALL = /.*/;

const bundle = await build({
	stdin: {
		contents: `
			export { LibraryViewer, excelColumnName } from "./src/renderer/src/features/library/components/library-viewers";
			export { buildThumbnailOrder } from "./src/renderer/src/features/library/components/pptx-viewer";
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
		"pptx-browser",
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
							export const ReadOnlyCanvasText = ({ text, fileName, privateContent, edgeCues, searchable }) => (
								<div
									data-mock-code-viewer=""
									data-file={fileName}
									data-private={String(Boolean(privateContent))}
									data-edge-cues={String(Boolean(edgeCues))}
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
	)
	.replaceAll(
		'from "pptx-browser"',
		`from ${JSON.stringify(`file://${req.resolve("pptx-browser")}`)}`,
	);

const tmpBundle = join(tmpdir(), `library-viewers-test-${process.pid}.mjs`);
writeFileSync(tmpBundle, code, "utf8");
const { LibraryViewer, excelColumnName, buildThumbnailOrder } = await import(
	pathToFileURL(tmpBundle).href
);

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

test("code viewer uses ReadOnlyCanvasText with syntax highlighting, edge cues, and search", async () => {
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
		assert.equal(viewer.getAttribute("data-edge-cues"), "true");
		assert.equal(viewer.getAttribute("data-searchable"), "true");
		assert.equal(host.querySelector("pre"), null);
	} finally {
		await unmount();
	}
});

test("spreadsheet viewer supports multi-sheet tabs and AA+ column headers", async () => {
	const wb = XLSX.utils.book_new();
	const wideHeader = Array.from({ length: 30 }, (_, i) => `Col ${i + 1}`);
	const wideRow = Array.from({ length: 30 }, (_, i) => `Val ${i + 1}`);
	const sheet1 = XLSX.utils.aoa_to_sheet([wideHeader, wideRow]);
	const sheet2 = XLSX.utils.aoa_to_sheet([
		["Region", "Total"],
		["North", "1200"],
	]);
	XLSX.utils.book_append_sheet(wb, sheet1, "Summary");
	XLSX.utils.book_append_sheet(wb, sheet2, "Breakdown");
	const bytes = new Uint8Array(
		XLSX.write(wb, { type: "array", bookType: "xlsx" }),
	);

	globalThis.__viewerTestBytes = {
		bytes,
		mimeType:
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		error: null,
		loading: false,
	};
	const asset = makeAsset({
		kind: "spreadsheet",
		derived_name: "q1.xlsx",
		name: "Q1 Report",
	});
	const { host, unmount } = await mountViewer({ asset, expanded: true });
	try {
		const tabs = host.querySelectorAll('[role="tab"]');
		assert.equal(tabs.length, 2, "renders tabs for both sheets");
		assert.equal(tabs[0].textContent, "Summary");
		assert.equal(tabs[0].getAttribute("aria-selected"), "true");
		assert.equal(tabs[1].textContent, "Breakdown");
		assert.equal(tabs[1].getAttribute("aria-selected"), "false");

		const headers = [...host.querySelectorAll("thead th")].map(
			(th) => th.textContent,
		);
		assert.equal(headers[0], "#");
		assert.equal(headers[1], "A");
		assert.equal(headers[26], "Z");
		assert.equal(headers[27], "AA");
		assert.equal(headers[30], "AD");

		await act(async () => {
			tabs[1].click();
		});
		assert.equal(tabs[1].getAttribute("aria-selected"), "true");
		assert.ok(host.textContent.includes("North"));
		assert.ok(host.textContent.includes("1200"));
	} finally {
		await unmount();
	}
});
