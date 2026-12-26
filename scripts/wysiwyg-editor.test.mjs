import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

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
	"HTMLInputElement",
	"Event",
	"MouseEvent",
	"KeyboardEvent",
	"InputEvent",
	"MutationObserver",
	"Node",
	"Element",
	"Text",
	"Range",
	"DOMRect",
]) {
	if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.document.queryCommandState = () => false;
window.document.queryCommandValue = () => "";
window.document.execCommand = (command, _showUi, value) => {
	const sel = window.getSelection();
	if (!sel?.rangeCount) return false;
	const range = sel.getRangeAt(0);
	if (command === "formatBlock" && typeof value === "string") {
		let block = range.startContainer;
		while (
			block?.parentElement &&
			!block.parentElement.hasAttribute("data-wysiwyg-editor-root")
		) {
			block = block.parentElement;
		}
		if (block instanceof Element) {
			const next = document.createElement(value.replace(/[<>]/g, ""));
			while (block.firstChild) next.appendChild(block.firstChild);
			block.replaceWith(next);
			const nextRange = document.createRange();
			nextRange.selectNodeContents(next);
			nextRange.collapse(false);
			sel.removeAllRanges();
			sel.addRange(nextRange);
		}
		return true;
	}
	return true;
};

const { createRoot } = req("react-dom/client");

const STUBS =
	/shared\/components\/ui$|\/i18n$|use-locale$|find-replace-widget$|inline-edit$|insert-image-dialog$|insert-link-dialog$|insert-table-popover$|base-dialog$|speak-control$|speech-store$|speech-target$|conversation-input-store$|composer-field$|toast-manager$|document-buffers$|close-report$|open-in-canvas$|i18n\/messages$/;
const ALL = /.*/;

const bundle = await build({
	stdin: {
		contents: `
			export { WysiwygMarkdownEditor } from "./src/renderer/src/features/chat/components/canvas/wysiwyg-markdown-editor";
			export { estimateSlashMenuHeight, filterSlashCommands, getSlashCommands } from "./src/renderer/src/features/chat/components/canvas/wysiwyg/slash-command-menu";
			export { isSafeExternalUrl } from "./src/renderer/src/features/chat/components/canvas/wysiwyg/selection-bubble-toolbar";
			export { htmlToMarkdown } from "./src/renderer/src/features/chat/components/canvas/wysiwyg-utils";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
	external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react"],
	jsx: "automatic",
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	loader: { ".css": "empty" },
	plugins: [
		{
			name: "wysiwyg-test-stubs",
			setup(b) {
				b.onResolve({ filter: STUBS }, (args) => ({
					path: args.path,
					namespace: "stub",
				}));
				b.onLoad({ filter: ALL, namespace: "stub" }, ({ path }) => {
					let contents = "export {};";
					if (path.endsWith("shared/components/ui")) {
						contents = `
							import React from "react";
							export const Button = React.forwardRef(({ variant, size, asChild, ...props }, ref) => <button ref={ref} data-variant={variant} {...props} />);
							export const Alert = ({ variant, ...props }) => <div role="alert" {...props} />;
							export const Textarea = (props) => <textarea {...props} />;
							export const Tooltip = ({ children }) => <>{children}</>;
							export const DropdownMenu = ({ children }) => <>{children}</>;
							export const DropdownMenuTrigger = ({ children }) => <>{children}</>;
							export const DropdownMenuContent = ({ children }) => <div data-dropdown-content="">{children}</div>;
							export const DropdownMenuItem = ({ children, onSelect, ...props }) => <button type="button" onClick={onSelect} {...props}>{children}</button>;
							export const DropdownMenuSeparator = () => null;
							export const Select = ({ value, onValueChange, onOpenChange, children }) => <div data-select-value={value} onClick={() => onOpenChange?.(true)}>{children}</div>;
							export const SelectTrigger = React.forwardRef(({ selectSize, children, ...props }, ref) => <button type="button" ref={ref} data-select-trigger="" {...props}>{children}</button>);
							export const SelectValue = () => null;
							export const SelectContent = ({ children }) => <div data-select-content="">{children}</div>;
							export const SelectItem = ({ value, children }) => <div data-select-item={value}>{children}</div>;
						`;
					} else if (path.endsWith("/i18n")) {
						// The graph now reaches link-open -> canonical-sessions-store and the
						// canvas store, which use the formatters too; the identity stubs
						// keep the bundle small without inventing catalogue text.
						contents = [
							"export const t = (key) => key;",
							"export const translate = (key) => key;",
							"export const translateRaw = (key) => key;",
							"export const currentLocale = () => 'en';",
							"export const isolateLtr = (value) => value;",
							"export const formatList = (items) => items.join(', ');",
							"export const formatByteQuantity = (value) => String(value);",
							"export const formatBytes = (value) => String(value);",
							"export const formatDate = (value) => String(value);",
							"export const formatDateTime = (value) => String(value);",
							"export const formatCompactDuration = (value) => String(value);",
							"export const formatDuration = (value) => String(value);",
							"export const formatDurationParts = (value) => [String(value)];",
							"export const formatDurationUnit = (value) => String(value);",
							"export const formatSettledDuration = (value) => String(value);",
							"export const formatClauses = (items) => items.join(', ');",
							"export const formatNumber = (value) => String(value);",
							"export const formatRelativeTime = (value) => String(value);",
							"export const formatTime = (value) => String(value);",
							"export const listSeparator = () => ', ';",
						].join(" ");
					} else if (path.endsWith("use-locale")) {
						contents = 'export const useI18nLocale = () => "en";';
					} else if (path.endsWith("find-replace-widget")) {
						contents = "export const FindReplaceWidget = () => null;";
					} else if (path.endsWith("inline-edit")) {
						contents = "export const InlineEdit = () => null;";
					} else if (path.endsWith("insert-image-dialog")) {
						contents = "export const InsertImageDialog = () => null;";
					} else if (path.endsWith("insert-link-dialog")) {
						contents = "export const InsertLinkDialog = () => null;";
					} else if (path.endsWith("insert-table-popover")) {
						contents = "export const InsertTablePopover = () => null;";
					} else if (path.endsWith("base-dialog")) {
						contents = "export const BaseDialog = () => null;";
					} else if (path.endsWith("speak-control")) {
						contents = `
							import { useEffect } from "react";
							export const useSpeakControl = () => ({ status: "idle" });
							export const useSpeakBinding = () => null;
							export const useSpeakDismissal = (key) => {
								useEffect(() => {
									if (key === null) return;
									return () => {
										globalThis.__dismissedSpeechKeys = globalThis.__dismissedSpeechKeys ?? [];
										globalThis.__dismissedSpeechKeys.push(key);
									};
								}, [key]);
							};
							export const SpeakButton = () => <button type="button" data-speak-button="" />;
						`;
					} else if (path.endsWith("speech-store")) {
						contents =
							"export const useSpeechStore = (sel) => sel({ speak: () => {} }); export const fetchSpeechFor = async () => null; export const selectionSpeechKey = (s, t) => `${s}:${t}`;";
					} else if (path.endsWith("speech-target")) {
						contents = "export const useSpeechBindingFor = () => null;";
					} else if (path.endsWith("conversation-input-store")) {
						// Link handling reaches the sessions store, but this editor has no staged previews.
						contents = `
							export const useConversationInputStore = (sel) => sel({ addAttachment: () => {} });
							export const composerHasUnsentPayload = () => false;
							export const hasPendingAttachmentIntake = () => false;
							export const composerPreviewPaths = () => [];
							export const setDraftPreviewOwners = () => {};
						`;
					} else if (path.endsWith("composer-field")) {
						contents = "export const insertQuoteIntoComposer = () => {};";
					} else if (path.endsWith("toast-manager")) {
						contents =
							"export const showSuccessToast = () => {}; export const showErrorToast = () => {};";
					} else if (path.endsWith("document-buffers")) {
						contents =
							"export const adoptBuffer = () => {}; export const bufferText = () => null; export const commitCanvasDocument = () => {}; export const proposeBuffer = () => {}; export const saveBuffer = async () => ({ status: 'written', replaced: false });";
					} else if (path.endsWith("close-report")) {
						contents = "export const closeDocumentBuffer = () => {};";
					} else if (path.endsWith("i18n/messages")) {
						contents =
							"export const t = (key) => key; export const translateRaw = (key) => key;";
					} else if (path.endsWith("open-in-canvas")) {
						contents =
							"export const openPathInCanvas = async () => false; export const opensInCanvas = () => false;";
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
	);

const tmpBundle = join(tmpdir(), `wysiwyg-editor-test-${process.pid}.mjs`);
writeFileSync(tmpBundle, code, "utf8");
const {
	WysiwygMarkdownEditor,
	estimateSlashMenuHeight,
	filterSlashCommands,
	getSlashCommands,
	isSafeExternalUrl,
	htmlToMarkdown,
} = await import(pathToFileURL(tmpBundle).href);

after(() => {
	try {
		unlinkSync(tmpBundle);
	} catch {}
	dom.window.close();
});

async function mountEditor(props) {
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(React.createElement(WysiwygMarkdownEditor, props));
	});
	return {
		host,
		unmount: async () => {
			await act(async () => root.unmount());
			host.remove();
		},
	};
}

const INLINE_CODE_MD_REGEX = /Hello `world` paragraph\./;
const PLAIN_MD_REGEX = /Hello world paragraph\./;
const BORDER_ZERO_CLASS_REGEX = /\bborder-0\b/;
const BG_TRANSPARENT_CLASS_REGEX = /\bbg-transparent\b/;

const SAMPLE_DOC = {
	id: "doc-1",
	title: "notes.md",
	path: "/tmp/notes.md",
	type: "markdown",
	content: "# Title\n\nHello world paragraph.\n",
};

test("filterSlashCommands matches by id, label, and markdown syntax cues", () => {
	const commands = getSlashCommands();
	assert.equal(commands.length, 11);
	assert.deepEqual(
		filterSlashCommands(commands, "div").map((item) => item.id),
		["divider"],
	);
	assert.deepEqual(
		filterSlashCommands(commands, "---").map((item) => item.id),
		["divider"],
	);
	assert.deepEqual(
		filterSlashCommands(commands, "##").map((item) => item.id),
		["h2", "h3"],
	);
	assert.deepEqual(filterSlashCommands(commands, "zzz-no-match"), []);
});

test("inline code toggles cleanly, updates aria-pressed, and round-trips to markdown", async () => {
	const { host, unmount } = await mountEditor({
		document: SAMPLE_DOC,
		surface: "transparent",
	});
	try {
		const editor = host.querySelector("[data-wysiwyg-editor-root]");
		assert.ok(editor);
		const p = editor.querySelector("p");
		const textNode = p.firstChild;
		assert.equal(textNode.nodeType, Node.TEXT_NODE);

		// Select "world" inside "Hello world paragraph."
		const range = document.createRange();
		range.setStart(textNode, 6);
		range.setEnd(textNode, 11);
		const sel = window.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);

		const inlineCodeButton = host.querySelector(
			'[aria-label="ui.canvas.wysiwyg_markdown_editor.inline_code_ctrl_e"]',
		);
		assert.ok(inlineCodeButton, "toolbar exposes inline code button");
		assert.equal(inlineCodeButton.getAttribute("aria-pressed"), "false");

		await act(async () => {
			inlineCodeButton.click();
		});
		assert.ok(editor.querySelector("code"), "wraps selection in <code>");
		assert.equal(editor.querySelector("code").textContent, "world");
		assert.equal(inlineCodeButton.getAttribute("aria-pressed"), "true");
		assert.match(htmlToMarkdown(editor.innerHTML), INLINE_CODE_MD_REGEX);

		// Toggling inline code a second time unwraps <code> back to plain prose.
		await act(async () => {
			inlineCodeButton.click();
		});
		assert.equal(editor.querySelector("code"), null, "unwraps <code>");
		assert.equal(inlineCodeButton.getAttribute("aria-pressed"), "false");
		assert.match(htmlToMarkdown(editor.innerHTML), PLAIN_MD_REGEX);
	} finally {
		await unmount();
	}
});

test("list buttons expose active aria-pressed state and borderless ghost TextStyle trigger", async () => {
	const { host, unmount } = await mountEditor({
		document: {
			...SAMPLE_DOC,
			id: "doc-list",
			content: "- [ ] Ship editor\n",
		},
	});
	try {
		const trigger = host.querySelector("[data-select-trigger]");
		assert.ok(trigger);
		assert.match(trigger.className, BORDER_ZERO_CLASS_REGEX);
		assert.match(trigger.className, BG_TRANSPARENT_CLASS_REGEX);

		const editor = host.querySelector("[data-wysiwyg-editor-root]");
		const taskLi = editor.querySelector("li.task-list-item");
		assert.ok(taskLi);
		const textNode = [...taskLi.childNodes].find(
			(node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim(),
		);
		const range = document.createRange();
		range.setStart(textNode, 1);
		range.collapse(true);
		const sel = window.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);

		await act(async () => {
			editor.dispatchEvent(new window.Event("input", { bubbles: true }));
		});

		const checklistBtn = host.querySelector(
			'[aria-label="ui.canvas.wysiwyg_markdown_editor.checklist"]',
		);
		const bulletBtn = host.querySelector(
			'[aria-label="ui.canvas.wysiwyg_markdown_editor.bullet_list"]',
		);
		const numberedBtn = host.querySelector(
			'[aria-label="ui.canvas.wysiwyg_markdown_editor.numbered_list"]',
		);
		assert.equal(checklistBtn.getAttribute("aria-pressed"), "true");
		assert.equal(bulletBtn.getAttribute("aria-pressed"), "false");
		assert.equal(numberedBtn.getAttribute("aria-pressed"), "false");
	} finally {
		await unmount();
	}
});

test("slash command menu opens on /query outside undo scope, executes divider, and ignores mid-word slashes", async () => {
	const { host, unmount } = await mountEditor({
		document: {
			...SAMPLE_DOC,
			id: "doc-slash",
			content: "foo/bar\n",
		},
	});
	try {
		const editor = host.querySelector("[data-wysiwyg-editor-root]");
		const p = editor.querySelector("p");

		// Mid-word slash (`foo/bar`) must NOT open the slash menu.
		const midRange = document.createRange();
		midRange.setStart(p.firstChild, p.firstChild.data.length);
		midRange.collapse(true);
		window.getSelection().removeAllRanges();
		window.getSelection().addRange(midRange);
		await act(async () => {
			editor.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		assert.equal(host.querySelector("[data-lo-slash-menu]"), null);

		// Leading `/div` opens the menu outside `[data-undo-scope="true"]`.
		p.textContent = "/div";
		const slashRange = document.createRange();
		slashRange.setStart(p.firstChild, 4);
		slashRange.collapse(true);
		window.getSelection().removeAllRanges();
		window.getSelection().addRange(slashRange);
		await act(async () => {
			editor.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		const menu = host.querySelector("[data-lo-slash-menu]");
		assert.ok(menu, "slash menu renders for /div");
		assert.equal(
			menu.closest('[data-undo-scope="true"]'),
			null,
			"slash menu must live outside undo scope",
		);
		assert.equal(menu.getAttribute("role"), "listbox");
		assert.equal(menu.hasAttribute("data-glass-overlay"), true);
		assert.equal(menu.hasAttribute("data-titlebar-no-drag"), true);
		const dividerOpt = menu.querySelector('[data-slash-command="divider"]');
		assert.ok(dividerOpt);
		assert.equal(dividerOpt.getAttribute("role"), "option");
		assert.equal(dividerOpt.getAttribute("aria-selected"), "true");
		assert.equal(editor.getAttribute("aria-controls"), menu.id);
		assert.equal(editor.getAttribute("aria-activedescendant"), dividerOpt.id);

		// Pressing Enter executes the Divider command and removes `/div`.
		await act(async () => {
			editor.dispatchEvent(
				new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
			);
		});
		assert.equal(host.querySelector("[data-lo-slash-menu]"), null);
		assert.equal(editor.getAttribute("aria-controls"), null);
		assert.equal(editor.getAttribute("aria-activedescendant"), null);
		assert.ok(editor.querySelector("hr"), "inserts <hr> divider");
		assert.equal(editor.textContent.includes("/div"), false);
	} finally {
		await unmount();
	}
});

test("estimateSlashMenuHeight matches full 11-item menu without hiding trailing commands", () => {
	assert.equal(estimateSlashMenuHeight(11, 900), 364);
	assert.equal(estimateSlashMenuHeight(1, 900), 44);
	assert.equal(estimateSlashMenuHeight(11, 400), 200);
});

test("unified SelectionBubbleToolbar appears on highlight and chrome=minimal hides the top bar", async () => {
	globalThis.__dismissedSpeechKeys = [];
	const { host, unmount } = await mountEditor({
		document: {
			...SAMPLE_DOC,
			id: "doc-bubble",
		},
		chrome: "minimal",
		surface: "transparent",
		conversationId: "conv-1",
	});
	try {
		assert.equal(
			host.querySelector(
				'[aria-label="ui.canvas.wysiwyg_markdown_editor.undo"]',
			),
			null,
			"minimal chrome omits the top toolbar",
		);
		const editor = host.querySelector("[data-wysiwyg-editor-root]");
		const p = editor.querySelector("p");
		const range = document.createRange();
		range.setStart(p.firstChild, 0);
		range.setEnd(p.firstChild, 5);
		// jsdom Range.getBoundingClientRect defaults to 0x0; provide a real rect.
		range.getBoundingClientRect = () => ({
			top: 120,
			bottom: 140,
			left: 40,
			right: 100,
			width: 60,
			height: 20,
			x: 40,
			y: 120,
			toJSON: () => ({}),
		});
		const sel = window.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);

		await act(async () => {
			document.dispatchEvent(new window.Event("selectionchange"));
		});

		const bubbles = host.querySelectorAll("[data-lo-selection-toolbar]");
		assert.equal(
			bubbles.length,
			1,
			"exactly one unified selection toolbar mounts (zero dual-popover collision)",
		);
		assert.ok(
			bubbles[0].hasAttribute("data-lo-selection-bubble"),
			"mounts SelectionBubbleToolbar",
		);
		assert.ok(
			bubbles[0].querySelector("[data-speak-button]"),
			"renders SpeakButton when conversationId speech scope is present",
		);
		assert.ok(
			bubbles[0].querySelector(
				'[aria-label="ui.canvas.wysiwyg_markdown_editor.inline_code_ctrl_e"]',
			),
		);
		assert.ok(
			bubbles[0].querySelector(
				'[aria-label="ui.common.actions.text_selection_controls.ask_for_an_edit"]',
			),
		);

		// Pressing Escape dismisses the bubble, calls useSpeakDismissal, and stays
		// dismissed when the Escape key is released.
		await act(async () => {
			document.dispatchEvent(
				new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
			);
			document.dispatchEvent(
				new window.KeyboardEvent("keyup", { key: "Escape", bubbles: true }),
			);
		});
		assert.equal(host.querySelector("[data-lo-selection-bubble]"), null);
		assert.equal(globalThis.__dismissedSpeechKeys.length, 1);
	} finally {
		await unmount();
	}
});

test("SelectionBubbleToolbar omits SpeakButton without speechScope and rejects unsafe link schemes", async () => {
	assert.equal(isSafeExternalUrl("https://example.com/path"), true);
	assert.equal(isSafeExternalUrl("http://example.com"), true);
	assert.equal(isSafeExternalUrl("mailto:team@example.com"), true);
	assert.equal(isSafeExternalUrl("javascript:alert(1)"), false);
	assert.equal(isSafeExternalUrl("data:text/html,boom"), false);
	assert.equal(isSafeExternalUrl("file:///etc/passwd"), false);

	const { host, unmount } = await mountEditor({
		document: {
			...SAMPLE_DOC,
			id: "doc-no-scope",
			content: "Plain prose.\n",
		},
	});
	try {
		const editor = host.querySelector("[data-wysiwyg-editor-root]");
		editor.innerHTML =
			'<p><a href="javascript:alert(1)">Unsafe link text</a></p>';
		const anchor = editor.querySelector("a");
		const range = document.createRange();
		range.selectNodeContents(anchor.firstChild);
		range.getBoundingClientRect = () => ({
			top: 120,
			bottom: 140,
			left: 40,
			right: 120,
			width: 80,
			height: 20,
			x: 40,
			y: 120,
			toJSON: () => ({}),
		});
		const sel = window.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);

		await act(async () => {
			document.dispatchEvent(new window.Event("selectionchange"));
		});

		const bubble = host.querySelector("[data-lo-selection-bubble]");
		assert.ok(bubble);
		assert.equal(
			bubble.querySelector("[data-speak-button]"),
			null,
			"never shows a dead disabled SpeakButton when speechScope is absent",
		);
		assert.equal(
			bubble.querySelector(
				'[aria-label="ui.common.actions.text_selection_controls.open_in_browser"]',
			),
			null,
			"never exposes Open in browser for javascript: URLs",
		);
	} finally {
		await unmount();
	}
});

test("SelectionBubbleToolbar opens a local web link in the app browser, never window.open", async () => {
	const calls = { browserOpen: [], external: [], windowOpen: [] };
	dom.window.open = (...args) => {
		calls.windowOpen.push(args);
		return null;
	};
	dom.window.api = {
		browser: {
			openUrl: async (url, sessionId) => {
				calls.browserOpen.push([url, sessionId]);
				return {};
			},
		},
		openExternal: async (url) => {
			calls.external.push(url);
			return { ok: true };
		},
	};
	const { host, unmount } = await mountEditor({
		document: { ...SAMPLE_DOC, id: "doc-bubble-local" },
		chrome: "minimal",
		surface: "transparent",
		conversationId: "conv-1",
	});
	try {
		const editor = host.querySelector("[data-wysiwyg-editor-root]");
		editor.innerHTML =
			'<p><a href="http://localhost:3000/preview">Local preview</a></p>';
		const anchor = editor.querySelector("a");
		const range = document.createRange();
		range.selectNodeContents(anchor.firstChild);
		range.getBoundingClientRect = () => ({
			top: 120,
			bottom: 140,
			left: 40,
			right: 120,
			width: 80,
			height: 20,
			x: 40,
			y: 120,
			toJSON: () => ({}),
		});
		const sel = window.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		await act(async () => {
			document.dispatchEvent(new window.Event("selectionchange"));
		});
		const bubble = host.querySelector("[data-lo-selection-bubble]");
		assert.ok(bubble);
		const open = bubble.querySelector(
			'[aria-label="ui.common.actions.text_selection_controls.open_in_browser"]',
		);
		assert.ok(open, "the bubble offers Open in browser for an http(s) link");
		await act(async () => {
			open.click();
		});
		await act(async () => {
			await new Promise((resolve) => setImmediate(resolve));
		});
		await act(async () => {
			await new Promise((resolve) => setImmediate(resolve));
		});
		assert.deepEqual(calls.windowOpen, [], "no raw window.open door");
		assert.deepEqual(
			calls.external,
			[],
			"a local web link never reaches the OS door",
		);
		assert.deepEqual(calls.browserOpen, [
			["http://localhost:3000/preview", null],
		]);
	} finally {
		dom.window.api = undefined;
		await unmount();
	}
});

test("toggleInlineCode protects <pre><code>, partial overlaps, cross-block ranges, ZWSP serialization, and undo", async () => {
	const changes = [];
	const { host, unmount } = await mountEditor({
		document: {
			...SAMPLE_DOC,
			id: "doc-inline-edge",
			content: "Intro text\n",
		},
		draft: {
			label: "Test editor",
			onChange: (md) => changes.push(md),
		},
	});
	try {
		const editor = host.querySelector("[data-wysiwyg-editor-root]");
		const inlineCodeButton = host.querySelector(
			'[aria-label="ui.canvas.wysiwyg_markdown_editor.inline_code_ctrl_e"]',
		);
		const sel = window.getSelection();

		// 1. Dragging from <p> into <pre><code> must NOT unwrap <pre>'s <code>.
		editor.innerHTML = "<p>Intro text</p><pre><code>const x = 1;</code></pre>";
		const preRange = document.createRange();
		preRange.setStart(editor.querySelector("p").firstChild, 0);
		preRange.setEnd(editor.querySelector("pre code").firstChild, 5);
		sel.removeAllRanges();
		sel.addRange(preRange);
		await act(async () => {
			inlineCodeButton.click();
		});
		assert.ok(editor.querySelector("pre > code"), "<pre><code> remains intact");

		// 2. Partial overlap ("Hello wo" across `world`) must NOT unwrap `world`.
		editor.innerHTML = "<p>Hello <code>world</code> tail</p>";
		const overlapRange = document.createRange();
		overlapRange.setStart(editor.querySelector("p").firstChild, 0);
		overlapRange.setEnd(editor.querySelector("p code").firstChild, 2);
		sel.removeAllRanges();
		sel.addRange(overlapRange);
		await act(async () => {
			inlineCodeButton.click();
		});
		const overlapCodes = editor.querySelectorAll("p code");
		assert.equal(overlapCodes.length, 1);
		assert.equal(overlapCodes[0].textContent, "Hello world");

		// 3. Cross-block range across two <p> nodes must NOT create <code><p>...</p></code>.
		editor.innerHTML = "<p>First paragraph</p><p>Second paragraph</p>";
		const paragraphs = editor.querySelectorAll("p");
		const crossRange = document.createRange();
		crossRange.setStart(paragraphs[0].firstChild, 6);
		crossRange.setEnd(paragraphs[1].firstChild, 6);
		sel.removeAllRanges();
		sel.addRange(crossRange);
		await act(async () => {
			inlineCodeButton.click();
		});
		assert.equal(editor.querySelector("code"), null);

		// 4. Collapsed inline code never leaks U+200B into serialized Markdown.
		changes.length = 0;
		editor.innerHTML = "<p>Hello world</p>";
		const p = editor.querySelector("p");
		const caret = document.createRange();
		caret.setStart(p.firstChild, 5);
		caret.collapse(true);
		sel.removeAllRanges();
		sel.addRange(caret);
		await act(async () => {
			inlineCodeButton.click();
		});
		const codeNode = editor.querySelector("code");
		assert.ok(codeNode);
		codeNode.firstChild.data += "foo";
		const afterType = document.createRange();
		afterType.setStart(codeNode.firstChild, codeNode.firstChild.data.length);
		afterType.collapse(true);
		sel.removeAllRanges();
		sel.addRange(afterType);
		await act(async () => {
			editor.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		assert.equal(
			changes.at(-1)?.includes("\u200B"),
			false,
			"serialized markdown never contains U+200B",
		);
		assert.ok(changes.at(-1)?.includes("`foo`"));

		// 5. Typing followed immediately by inline code gets its own undo step.
		editor.innerHTML = "<p>Hello world</p>";
		const undoButton = host.querySelector(
			'[aria-label="ui.canvas.wysiwyg_markdown_editor.undo"]',
		);
		const p2 = editor.querySelector("p");
		p2.firstChild.data = "Hello world!";
		const wordRange = document.createRange();
		wordRange.setStart(p2.firstChild, 6);
		wordRange.setEnd(p2.firstChild, 11);
		sel.removeAllRanges();
		sel.addRange(wordRange);
		await act(async () => {
			inlineCodeButton.click();
		});
		assert.ok(editor.querySelector("code"));
		await act(async () => {
			undoButton.click();
		});
		assert.equal(editor.querySelector("code"), null);
		assert.equal(
			editor.textContent,
			"Hello world!",
			"undoing inline code preserves typed text from immediately before",
		);
	} finally {
		await unmount();
	}
});

test("executeSlashCommand('/image') syncs draft immediately even if dialog is cancelled", async () => {
	const changes = [];
	const { host, unmount } = await mountEditor({
		document: {
			...SAMPLE_DOC,
			id: "doc-slash-image",
			content: "/image\n",
		},
		draft: {
			label: "Test draft",
			onChange: (md) => changes.push(md),
		},
	});
	try {
		const editor = host.querySelector("[data-wysiwyg-editor-root]");
		const p = editor.querySelector("p");
		const slashRange = document.createRange();
		slashRange.setStart(p.firstChild, p.firstChild.data.length);
		slashRange.collapse(true);
		window.getSelection().removeAllRanges();
		window.getSelection().addRange(slashRange);
		await act(async () => {
			editor.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		const imageOpt = host.querySelector('[data-slash-command="image"]');
		assert.ok(imageOpt);
		changes.length = 0;

		await act(async () => {
			imageOpt.click();
		});
		assert.equal(editor.textContent.includes("/image"), false);
		assert.equal(
			changes.length > 0 && !changes.at(-1).includes("/image"),
			true,
			"host draft stays synchronized after removing /image token",
		);
	} finally {
		await unmount();
	}
});

test("toggleList('task') converts an existing bullet list in place without stripping list items", async () => {
	const { host, unmount } = await mountEditor({
		document: {
			...SAMPLE_DOC,
			id: "doc-list-convert",
			content: "- [ ] First item\n- [ ] Second item\n",
		},
	});
	try {
		const editor = host.querySelector("[data-wysiwyg-editor-root]");
		const bulletBtn = host.querySelector(
			'[aria-label="ui.canvas.wysiwyg_markdown_editor.bullet_list"]',
		);
		const checklistBtn = host.querySelector(
			'[aria-label="ui.canvas.wysiwyg_markdown_editor.checklist"]',
		);

		const placeCaretInFirstItem = () => {
			const firstLi = editor.querySelector("li");
			const textNode = [...firstLi.childNodes].find(
				(n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim().length > 0,
			);
			const range = document.createRange();
			range.setStart(textNode, 1);
			range.collapse(true);
			window.getSelection().removeAllRanges();
			window.getSelection().addRange(range);
		};

		placeCaretInFirstItem();
		await act(async () => {
			bulletBtn.click();
		});
		assert.equal(editor.querySelectorAll("ul > li").length, 2);
		assert.equal(editor.querySelectorAll('input[type="checkbox"]').length, 0);

		placeCaretInFirstItem();
		await act(async () => {
			checklistBtn.click();
		});
		assert.equal(editor.querySelectorAll("ul > li.task-list-item").length, 2);
		assert.equal(editor.querySelectorAll('input[type="checkbox"]').length, 2);
		assert.equal(checklistBtn.getAttribute("aria-pressed"), "true");
	} finally {
		await unmount();
	}
});
