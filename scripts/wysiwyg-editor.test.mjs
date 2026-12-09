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
	/shared\/components\/ui$|shared\/i18n$|use-locale$|find-replace-widget$|inline-edit$|insert-image-dialog$|insert-link-dialog$|insert-table-popover$|base-dialog$|speak-control$|speech-store$|speech-target$|conversation-input-store$|composer-field$|toast-manager$|document-buffers$|close-report$/;
const ALL = /.*/;

const bundle = await build({
	stdin: {
		contents: `
			export { WysiwygMarkdownEditor } from "./src/renderer/src/features/chat/components/canvas/wysiwyg-markdown-editor";
			export { filterSlashCommands, getSlashCommands } from "./src/renderer/src/features/chat/components/canvas/wysiwyg/slash-command-menu";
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
					} else if (path.endsWith("shared/i18n")) {
						contents = "export const t = (key) => key;";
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
						contents =
							"export const useSpeakControl = () => ({ status: 'idle' }); export const SpeakButton = () => <button type='button' data-speak-button='' />;";
					} else if (path.endsWith("speech-store")) {
						contents =
							"export const useSpeechStore = (sel) => sel({ speak: () => {} }); export const fetchSpeechFor = async () => null; export const selectionSpeechKey = (s, t) => `${s}:${t}`;";
					} else if (path.endsWith("speech-target")) {
						contents = "export const useSpeechBindingFor = () => null;";
					} else if (path.endsWith("conversation-input-store")) {
						contents =
							"export const useConversationInputStore = (sel) => sel({ addAttachment: () => {} });";
					} else if (path.endsWith("composer-field")) {
						contents = "export const insertQuoteIntoComposer = () => {};";
					} else if (path.endsWith("toast-manager")) {
						contents = "export const showSuccessToast = () => {};";
					} else if (path.endsWith("document-buffers")) {
						contents =
							"export const adoptBuffer = () => {}; export const bufferText = () => null; export const commitCanvasDocument = () => {}; export const proposeBuffer = () => {}; export const saveBuffer = async () => ({ status: 'written', replaced: false });";
					} else if (path.endsWith("close-report")) {
						contents = "export const closeDocumentBuffer = () => {};";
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
	filterSlashCommands,
	getSlashCommands,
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
		assert.ok(menu.querySelector('[data-slash-command="divider"]'));

		// Pressing Enter executes the Divider command and removes `/div`.
		await act(async () => {
			editor.dispatchEvent(
				new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
			);
		});
		assert.equal(host.querySelector("[data-lo-slash-menu]"), null);
		assert.ok(editor.querySelector("hr"), "inserts <hr> divider");
		assert.equal(editor.textContent.includes("/div"), false);
	} finally {
		await unmount();
	}
});

test("unified SelectionBubbleToolbar appears on highlight and chrome=minimal hides the top bar", async () => {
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
			bubbles[0].querySelector(
				'[aria-label="ui.canvas.wysiwyg_markdown_editor.inline_code_ctrl_e"]',
			),
		);
		assert.ok(
			bubbles[0].querySelector(
				'[aria-label="ui.common.actions.text_selection_controls.ask_for_an_edit"]',
			),
		);
	} finally {
		await unmount();
	}
});
