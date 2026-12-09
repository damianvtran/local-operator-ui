import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * Comprehensive unit + jsdom integration suite for inline composer quotes:
 * pure `quote-composer.ts`, `reply-utils.ts`, `buildSendPayload`,
 * `remarkInlineQuotes` anti-spoofing, and live `MessageInput` / `UserRow` /
 * `MarkdownRenderer` integration.
 */

const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
const { window } = dom;
const liveTimers = [];
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;

const tracked =
	(real) =>
	(...args) => {
		const id = real(...args);
		liveTimers.push(id);
		return id;
	};
globalThis.setTimeout = tracked(realSetTimeout);
globalThis.setInterval = tracked(realSetInterval);
window.setTimeout = tracked(realSetTimeout);
window.setInterval = tracked(realSetInterval);

for (const [key, value] of Object.entries({
	window,
	document: window.document,
	localStorage: window.localStorage,
	sessionStorage: window.sessionStorage,
	HTMLElement: window.HTMLElement,
	HTMLTextAreaElement: window.HTMLTextAreaElement,
	HTMLInputElement: window.HTMLInputElement,
	HTMLButtonElement: window.HTMLButtonElement,
	Element: window.Element,
	Node: window.Node,
	Event: window.Event,
	CustomEvent: window.CustomEvent,
	FocusEvent: window.FocusEvent,
	KeyboardEvent: window.KeyboardEvent,
	InputEvent: window.InputEvent,
	MouseEvent: window.MouseEvent,
	ClipboardEvent: window.ClipboardEvent,
	getComputedStyle: window.getComputedStyle.bind(window),
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	MutationObserver: window.MutationObserver,
	requestAnimationFrame: (callback) => realSetTimeout(() => callback(0), 0),
	cancelAnimationFrame: (id) => clearTimeout(id),
})) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}

Object.defineProperty(window.document, "visibilityState", { value: "hidden" });
Object.defineProperty(window.document, "hidden", {
	configurable: true,
	value: true,
});

const mediaQueries = new Map();
window.matchMedia = (query) => {
	const key = String(query);
	if (!mediaQueries.has(key)) {
		mediaQueries.set(key, {
			matches: false,
			media: key,
			onchange: null,
			addListener: () => {},
			removeListener: () => {},
			addEventListener: () => {},
			removeEventListener: () => {},
			dispatchEvent: () => false,
		});
	}
	return mediaQueries.get(key);
};

window.electron = {
	ipcRenderer: {
		on: () => () => {},
		removeListener: () => {},
		send: () => {},
		invoke: async (channel) =>
			channel === "get-platform-info"
				? { platform: "darwin" }
				: { canceled: true, filePaths: [] },
	},
};

const answer = (request) => {
	if (request.op === "config.get")
		return { values: { hosting: "local", model_name: "mock" } };
	if (request.op === "capabilities")
		return {
			desktop_available: true,
			features: { commands: 1, session_credential: 1 },
		};
	if (request.op === "commands.list") return { commands: [] };
	if (request.op === "providers.list") return { providers: [] };
	return {};
};

globalThis.fetch = async (_url, init) => {
	let request = {};
	try {
		request = JSON.parse(init?.body ?? "{}");
	} catch {
		request = {};
	}
	return {
		ok: true,
		status: 200,
		json: async () => ({ status: 200, body: { result: answer(request) } }),
	};
};

const bundle = await build({
	stdin: {
		contents: `
			export * from "./src/renderer/src/features/chat/components/quote-composer.ts";
			export * from "./src/renderer/src/features/chat/utils/reply-utils.ts";
			export * from "./src/renderer/src/features/chat/components/quote-citation-remark.ts";
			export { CREDENTIAL_MARKER } from "./src/renderer/src/features/chat/components/credential-capture.ts";
			export { atTokenSpans } from "./src/renderer/src/features/chat/components/at-token.ts";
			export { slashTokenSpan } from "./src/renderer/src/features/chat/components/slash-token.ts";
			export { planSkillMentions, renderSkillBlock } from "./src/renderer/src/features/chat/components/skill-invocation.ts";
			export { buildSendPayload } from "./src/renderer/src/shared/store/canonical-sessions-store.ts";
			export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store.ts";
			export { insertQuoteIntoComposer } from "./src/renderer/src/features/chat/composer-field.ts";
			export { MessageInput } from "./src/renderer/src/shared/components/composer/message-input.tsx";
			export { MarkdownRenderer } from "./src/renderer/src/features/chat/components/markdown-renderer.tsx";
			export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript.tsx";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
	jsx: "automatic",
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
		"@assets": `${process.cwd()}/src/renderer/src/assets`,
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	define: { "import.meta.env": "{}" },
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	write: false,
});

const bundlePath = new URL(
	`./_inline-quote-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const mod = await import(bundlePath.href);
await unlink(bundlePath);

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { act } = React;
const h = React.createElement;

const client = new mod.QueryClient({
	defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});
let root;

after(() => {
	root?.unmount();
	client.clear();
	for (const id of liveTimers) {
		clearTimeout(id);
		clearInterval(id);
	}
	dom.window.close();
});

const settle = async () => {
	for (let i = 0; i < 4; i += 1) {
		await act(async () => {
			await Promise.resolve();
		});
	}
	for (let i = 0; i < 6; i += 1) {
		await act(async () => {
			await new Promise((resolve) => realSetTimeout(resolve, 0));
			await new Promise((resolve) => setImmediate(resolve));
		});
	}
};

/* -------------------------------------------------------------------------- */
/* 1. quoteSnippet & formatQuoteMarker                                        */
/* -------------------------------------------------------------------------- */

test("quoteSnippet handles Latin, 1-char, 26-unit truncation, CJK, RTL/Urdu, emoji, and brackets", () => {
	assert.equal(mod.quoteSnippet("a"), "a");
	assert.equal(
		mod.quoteSnippet("  hello   world\n\nagain  "),
		"hello world again",
	);
	assert.equal(
		mod.quoteSnippet("12345678901234567890123456"),
		"12345678901234567890123456",
	);
	assert.equal(
		mod.quoteSnippet("123456789012345678901234567"),
		"1234567890123456789012345\u2026",
	);
	// CJK wide glyphs count 2 display units each (12 wide = 24 <= 25 + ellipsis).
	const cjk = "データベースの移行スクリプトを確認してください";
	const cjkShort = mod.quoteSnippet(cjk);
	assert.equal(cjkShort.endsWith("\u2026"), true);
	assert.equal(Array.from(cjkShort).length, 13);
	// RTL / Urdu text survives cleanly and truncates on code points.
	const urdu = "براہ کرم اس تبدیلی کی تصدیق کریں اور نتائج بھیجیں";
	const urduShort = mod.quoteSnippet(urdu);
	assert.equal(urduShort.endsWith("\u2026"), true);
	assert.ok(Array.from(urduShort).length <= 26);
	// Emoji surrogate pairs are never split.
	const emojis = "🚀🔥✨🎉💡🛠️📦🧪🧭🛡️🎯📈🔍🧩";
	const emojiShort = mod.quoteSnippet(emojis);
	assert.equal(emojiShort.endsWith("\u2026"), true);
	for (let i = 0; i < emojiShort.length; i += 1) {
		const code = emojiShort.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = emojiShort.charCodeAt(i + 1);
			assert.ok(next >= 0xdc00 && next <= 0xdfff, "no lone high surrogate");
			i += 1;
		}
	}
	// Literal closing curly quote `”` is normalized to `"` so `”]` cannot break marker grammar.
	const bracketed = "say \u201Chello]\u201D now";
	assert.equal(mod.quoteSnippet(bracketed).includes("\u201D"), false);
	assert.equal(mod.quoteSnippet(bracketed), 'say \u201Chello]" now');
});

test("formatQuoteMarker uses NBSP + NBHYPHEN and never falsely matches CREDENTIAL_MARKER", () => {
	const credText = "[Credential #1, 19 chars]";
	const marker = mod.formatQuoteMarker(1, credText);
	assert.ok(marker.startsWith("[Quote\u00A0#1:\u00A0\u201C"));
	assert.ok(marker.endsWith("\u201D]"));
	assert.equal(marker.includes(" "), false);
	mod.CREDENTIAL_MARKER.lastIndex = 0;
	assert.equal(mod.CREDENTIAL_MARKER.test(marker), false);
	const hyphenMarker = mod.formatQuoteMarker(2, "multi-step-plan");
	assert.equal(hyphenMarker.includes("-"), false);
	assert.equal(hyphenMarker.includes("\u2011"), true);
});

/* -------------------------------------------------------------------------- */
/* 2. findQuoteSpans, maskQuoteMarkers & stripQuoteMarkers                    */
/* -------------------------------------------------------------------------- */

test("findQuoteSpans distinguishes duplicate-prefix quotes via #N and finds copied duplicates", () => {
	const text1 = "The exact same prefix across two distinct paragraphs — alpha";
	const text2 = "The exact same prefix across two distinct paragraphs — beta";
	const r1 = { id: "r1", index: 1, text: text1 };
	const r2 = { id: "r2", index: 2, text: text2 };
	const m1 = mod.formatQuoteMarker(1, text1);
	const m2 = mod.formatQuoteMarker(2, text2);
	assert.notEqual(m1, m2);

	const buf = `Start ${m1} mid ${m2} copy ${m1} end`;
	const spans = mod.findQuoteSpans(buf, [
		r1,
		r2,
		{ id: "legacy", text: "ignored" },
	]);
	assert.equal(spans.length, 3);
	assert.equal(spans[0].reply.id, "r1");
	assert.equal(spans[1].reply.id, "r2");
	assert.equal(spans[2].reply.id, "r1");
	assert.equal(buf.slice(spans[0].start, spans[0].end), m1);
	assert.equal(buf.slice(spans[1].start, spans[1].end), m2);
	assert.equal(buf.slice(spans[2].start, spans[2].end), m1);
});

test("maskQuoteMarkers preserves exact length/offsets and suppresses @, /, $ sigils inside quotes", () => {
	const quoted = "Check /compact @src/app.ts and $deploy right away";
	const r1 = { id: "r1", index: 1, text: quoted };
	const m1 = mod.formatQuoteMarker(1, quoted);
	const buf = `Look at ${m1} and keep $real`;
	const spans = mod.findQuoteSpans(buf, [r1]);
	assert.equal(spans.length, 1);

	// O(1) identity fast path when no spans exist.
	assert.equal(mod.maskQuoteMarkers("plain text", []), "plain text");

	const masked = mod.maskQuoteMarkers(buf, spans);
	assert.equal(masked.length, buf.length);
	assert.equal(mod.atTokenSpans(masked).length, 0);
	assert.equal(
		mod.slashTokenSpan(masked, spans[0].start + 10, new Set(["compact"])),
		null,
	);
	assert.deepEqual(
		mod.planSkillMentions(masked, ["deploy", "real"]).map((m) => m.name),
		["real"],
	);

	// stripQuoteMarkers leaves approval/ask ordinals clean.
	assert.equal(mod.stripQuoteMarkers(`${m1} 1`, [r1]), "1");
	assert.equal(mod.stripQuoteMarkers(`yes ${m1}`, [r1]), "yes");
	assert.equal(mod.stripQuoteMarkers(`a ${m1} b`, [r1]), "a b");
	assert.equal(mod.stripQuoteMarkers(`${m1} `, [r1]), "");
});

/* -------------------------------------------------------------------------- */
/* 3. insertQuoteAt                                                           */
/* -------------------------------------------------------------------------- */

test("insertQuoteAt respects collapsed cursor, protects highlighted selection, and handles smart spaces", () => {
	const r1 = { id: "r1", index: 1, text: "first quote" };
	const r2 = { id: "r2", index: 2, text: "second quote" };
	const m1 = mod.formatQuoteMarker(1, r1.text);
	const m2 = mod.formatQuoteMarker(2, r2.text);

	// Mid-sentence collapsed cursor.
	const mid = mod.insertQuoteAt(
		"hello world",
		{ touched: true, start: 5, end: 5 },
		r1,
	);
	assert.equal(mid.nextBuffer, `hello ${m1} world`);
	assert.equal(mid.nextCaret, `hello ${m1} `.length);

	// Non-collapsed selection must append rather than clobber highlighted draft.
	const nonCollapsed = mod.insertQuoteAt(
		"keep my draft",
		{ touched: true, start: 0, end: 4 },
		r1,
	);
	assert.equal(nonCollapsed.nextBuffer, `keep my draft ${m1} `);
	assert.equal(nonCollapsed.nextCaret, nonCollapsed.nextBuffer.length);

	// Untouched field appends at end.
	const untouched = mod.insertQuoteAt(
		"existing",
		{ touched: false, start: 0, end: 0 },
		r1,
	);
	assert.equal(untouched.nextBuffer, `existing ${m1} `);

	// Back-to-back quotes keep single space separator.
	const first = mod.insertQuoteAt("", null, r1);
	const second = mod.insertQuoteAt(
		first.nextBuffer,
		{ touched: true, start: first.nextCaret, end: first.nextCaret },
		r2,
	);
	assert.equal(second.nextBuffer, `${m1} ${m2} `);

	// Caret strictly inside an existing quote marker snaps past its right edge.
	const inside = mod.insertQuoteAt(
		first.nextBuffer,
		{ touched: true, start: 4, end: 4 },
		r2,
	);
	assert.equal(inside.nextBuffer, `${m1} ${m2} `);
});

/* -------------------------------------------------------------------------- */
/* 4. Atomic navigation, selection snap, delete, move, repair, remap, etc.    */
/* -------------------------------------------------------------------------- */

test("atomic arrow, shift-arrow, selection snap, delete, remove, move, repair, remap, graveyard, payloadToInlineDraft", () => {
	const r1 = { id: "r1", index: 1, text: "alpha quote" };
	const r2 = { id: "r2", index: 2, text: "beta quote" };
	const m1 = mod.formatQuoteMarker(1, r1.text);
	const m2 = mod.formatQuoteMarker(2, r2.text);
	const buf = `pre ${m1} mid ${m2} post`;
	const spans = mod.findQuoteSpans(buf, [r1, r2]);
	const [s1, s2] = spans;

	// ArrowLeft / ArrowRight jump atomically.
	assert.equal(
		mod.quoteArrowTarget(spans, s1.end, s1.end, "ArrowLeft"),
		s1.start,
	);
	assert.equal(
		mod.quoteArrowTarget(spans, s1.start, s1.start, "ArrowRight"),
		s1.end,
	);
	assert.equal(mod.quoteArrowTarget(spans, 0, 0, "ArrowRight"), null);

	// Shift+Arrow extends and contracts in both forward and backward directions.
	assert.deepEqual(
		mod.quoteShiftArrowTarget(spans, s1.start, s1.start, "none", "ArrowRight"),
		{ start: s1.start, end: s1.end, direction: "forward" },
	);
	assert.deepEqual(
		mod.quoteShiftArrowTarget(spans, s1.start, s1.end, "forward", "ArrowLeft"),
		{ start: s1.start, end: s1.start, direction: "forward" },
	);
	assert.deepEqual(
		mod.quoteShiftArrowTarget(spans, s1.end, s1.end, "none", "ArrowLeft"),
		{ start: s1.start, end: s1.end, direction: "backward" },
	);
	assert.deepEqual(
		mod.quoteShiftArrowTarget(
			spans,
			s1.start,
			s1.end,
			"backward",
			"ArrowRight",
		),
		{ start: s1.end, end: s1.end, direction: "forward" },
	);

	// snapQuoteSelection snaps collapsed carets to nearest edge & expands ranges outward.
	assert.deepEqual(mod.snapQuoteSelection(spans, s1.start + 2, s1.start + 2), {
		start: s1.start,
		end: s1.start,
		direction: "none",
	});
	assert.deepEqual(mod.snapQuoteSelection(spans, s1.end - 2, s1.end - 2), {
		start: s1.end,
		end: s1.end,
		direction: "none",
	});
	assert.deepEqual(
		mod.snapQuoteSelection(spans, s1.start + 3, s2.start + 3, "forward"),
		{ start: s1.start, end: s2.end, direction: "forward" },
	);

	// quoteDeleteSpan & removeQuoteSpan.
	assert.equal(
		mod.quoteDeleteSpan(spans, s1.end, s1.end, "Backspace")?.start,
		s1.start,
	);
	assert.equal(
		mod.quoteDeleteSpan(spans, s1.start, s1.start, "Delete")?.start,
		s1.start,
	);
	const removedMid = mod.removeQuoteSpan(buf, s1);
	assert.equal(removedMid.nextBuffer, `pre mid ${m2} post`);
	assert.equal(
		mod.removeQuoteSpan(`${m1} `, { start: 0, end: m1.length }).nextBuffer,
		"",
	);

	// moveQuoteSpan moves forward, backward, and ignores self-drop.
	assert.equal(mod.moveQuoteSpan(buf, s1, s1.start + 2), null);
	const movedForward = mod.moveQuoteSpan(buf, s1, buf.length);
	assert.ok(movedForward);
	assert.equal(movedForward.nextBuffer, `pre mid ${m2} post ${m1} `);
	const movedBack = mod.moveQuoteSpan(buf, s2, 0);
	assert.ok(movedBack);
	assert.equal(movedBack.nextBuffer, `${m2} pre ${m1} mid post`);

	// reconcileQuoteEdit strips broken partial remnants cleanly.
	const brokenTail = buf.slice(0, s1.end - 3) + buf.slice(s1.end);
	const repairedTail = mod.reconcileQuoteEdit(buf, [r1, r2], brokenTail);
	assert.equal(repairedTail.repaired, true);
	assert.equal(repairedTail.nextBuffer, `pre mid ${m2} post`);
	// Intact edits do not trigger repair.
	const intactEdit = mod.reconcileQuoteEdit(buf, [r1, r2], `${buf}!`);
	assert.equal(intactEdit.repaired, false);

	// remapConflictingQuoteIndices renumbers colliding #1 cleanly.
	const incomingReply = { id: "inc1", index: 1, text: "incoming quote" };
	const incomingText = `Here ${mod.formatQuoteMarker(1, incomingReply.text)}`;
	const remapped = mod.remapConflictingQuoteIndices(
		incomingText,
		[incomingReply],
		buf,
		[r1, r2],
	);
	assert.equal(remapped.replies[0].index, 3);
	assert.equal(
		remapped.text,
		`Here ${mod.formatQuoteMarker(3, incomingReply.text)}`,
	);

	// Graveyard remembers and resurrects.
	mod.clearQuoteGraveyard("conv-grave");
	mod.rememberQuoteGraveyard("conv-grave", [r1, r2]);
	const resurrected = mod.resurrectQuotesFromGraveyard("conv-grave", buf, []);
	assert.equal(resurrected.length, 2);
	assert.deepEqual(resurrected.map((r) => r.text).sort(), [
		"alpha quote",
		"beta quote",
	]);

	// payloadToInlineDraft restores interleaved quotes and strips `<operator-skills>` tail.
	const skillTail = mod.renderSkillBlock([
		{ name: "demo", body: "skill body" },
	]);
	const serialized = `First <reply-to>quote one</reply-to> and <reply-to>quote two</reply-to>\n\n${skillTail}`;
	const draft = mod.payloadToInlineDraft(serialized);
	assert.equal(draft.replies.length, 2);
	assert.equal(draft.replies[0].index, 1);
	assert.equal(draft.replies[1].index, 2);
	assert.equal(
		mod.buildSendPayload(draft.currentInput, draft.replies),
		"First <reply-to>quote one</reply-to> and <reply-to>quote two</reply-to>",
	);
});

/* -------------------------------------------------------------------------- */
/* 5. buildSendPayload, parseInlineReplies, extractInlineQuotes, remark       */
/* -------------------------------------------------------------------------- */

test("buildSendPayload expands inline quotes, ignores unreferenced indexed replies, and preserves legacy prefix", () => {
	const r1 = { id: "r1", index: 1, text: "inline one" };
	const r2 = { id: "r2", index: 2, text: "deleted inline" };
	const legacy = { id: "leg", text: "legacy top quote" };
	const m1 = mod.formatQuoteMarker(1, r1.text);

	assert.equal(
		mod.buildSendPayload(`Look at ${m1} please`, [r1, r2]),
		"Look at <reply-to>inline one</reply-to> please",
	);
	assert.equal(
		mod.buildSendPayload("Just prose", [legacy]),
		"<reply-to>legacy top quote</reply-to>\nJust prose",
	);
	assert.equal(
		mod.buildSendPayload(`And ${m1} inline`, [legacy, r1]),
		"<reply-to>legacy top quote</reply-to>\nAnd <reply-to>inline one</reply-to> inline",
	);
});

test("parseInlineReplies and extractInlineQuotes protect code fences, inline backticks, multi-paragraph quotes, and avoid sentinel collisions", () => {
	const body = [
		"Intro <reply-to>para 1\n\npara 2</reply-to> mid",
		"Inline code `<reply-to>stay literal</reply-to>` stays verbatim.",
		"```xml",
		"<reply-to>fenced literal</reply-to>",
		"```",
		"~~~",
		"<reply-to>tilde fenced</reply-to>",
		"~~~",
		"And literal \uE000LOQ:0\uE001 collision test <reply-to>second real</reply-to>.",
	].join("\n");

	const extracted = mod.extractInlineQuotes(body);
	assert.equal(extracted.quotes.length, 2);
	assert.equal(extracted.quotes[0].text, "para 1\n\npara 2");
	assert.equal(extracted.quotes[1].text, "second real");
	assert.notEqual(extracted.sentinelPrefix, "\uE000LOQ:");
	assert.equal(
		extracted.markdown.includes("`<reply-to>stay literal</reply-to>`"),
		true,
	);
	assert.equal(
		extracted.markdown.includes("<reply-to>fenced literal</reply-to>"),
		true,
	);
	assert.equal(
		extracted.markdown.includes("<reply-to>tilde fenced</reply-to>"),
		true,
	);

	const stripped = mod.stripInlineReplies(body);
	assert.equal(stripped.includes("para 1"), false);
	assert.equal(stripped.includes("second real"), false);
	assert.equal(stripped.includes("`<reply-to>stay literal</reply-to>`"), true);
	assert.equal(stripped.includes("<reply-to>fenced literal</reply-to>"), true);
});

test("remarkInlineQuotes converts only real text-node sentinels and skips code nodes", () => {
	const quotes = [
		{ index: 0, text: "real quoted text", snippet: "real quoted text" },
	];
	const sentinelPrefix = "\uE000LOQ:";
	const tree = {
		type: "root",
		children: [
			{
				type: "paragraph",
				children: [
					{
						type: "text",
						value: `Before ${sentinelPrefix}0\uE001 after`,
					},
					{
						type: "inlineCode",
						value: `${sentinelPrefix}0\uE001`,
					},
				],
			},
			{
				type: "code",
				value: `${sentinelPrefix}0\uE001`,
			},
		],
	};

	mod.remarkInlineQuotes({ quotes, sentinelPrefix })(tree);
	const para = tree.children[0];
	assert.equal(para.children[0].type, "text");
	assert.equal(para.children[0].value, "Before ");
	assert.equal(para.children[1].type, "link");
	assert.equal(para.children[1].url, "#lo-quote/0");
	assert.equal(para.children[1].title, "real quoted text");
	assert.equal(para.children[1].children[0].value, "real quoted text");
	assert.equal(para.children[2].type, "text");
	assert.equal(para.children[2].value, " after");
	// inlineCode and code nodes untouched.
	assert.equal(para.children[3].type, "inlineCode");
	assert.equal(para.children[3].value, `${sentinelPrefix}0\uE001`);
	assert.equal(tree.children[1].type, "code");
	assert.equal(tree.children[1].value, `${sentinelPrefix}0\uE001`);
});

/* -------------------------------------------------------------------------- */
/* 6. jsdom integration: MessageInput, QuoteChipLayer, UserRow, Markdown      */
/* -------------------------------------------------------------------------- */

const setTextareaValue = (textarea, value, caret = value.length) => {
	const setter = Object.getOwnPropertyDescriptor(
		window.HTMLTextAreaElement.prototype,
		"value",
	).set;
	setter.call(textarea, value);
	textarea.setSelectionRange(caret, caret);
	textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
};

/**
 * Give mirror `[data-quote-run]` spans deterministic single-line rects in jsdom
 * so `QuoteChipLayer` mounts real interactive `<QuoteChip>` buttons.
 */
const installFakeQuoteRects = () => {
	const origGetClientRects = window.HTMLElement.prototype.getClientRects;
	const origGetBoundingClientRect =
		window.HTMLElement.prototype.getBoundingClientRect;
	window.HTMLElement.prototype.getBoundingClientRect = function () {
		if (this.hasAttribute("data-quote-run")) {
			return {
				left: 10,
				top: 10,
				right: 160,
				bottom: 27,
				width: 150,
				height: 17,
				x: 10,
				y: 10,
				toJSON: () => ({}),
			};
		}
		return {
			left: 0,
			top: 0,
			right: 500,
			bottom: 100,
			width: 500,
			height: 100,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		};
	};
	window.HTMLElement.prototype.getClientRects = function () {
		if (this.hasAttribute("data-quote-run")) {
			return [this.getBoundingClientRect()];
		}
		return origGetClientRects.call(this);
	};
	return () => {
		window.HTMLElement.prototype.getClientRects = origGetClientRects;
		window.HTMLElement.prototype.getBoundingClientRect =
			origGetBoundingClientRect;
	};
};

test("MessageInput inserts quotes at tracked cursor after blur, supports multiple quotes, atomic Backspace, Undo/Redo, chip clear, and interleaved submit", async () => {
	const restoreRects = installFakeQuoteRects();
	const convId = "conv-inline-integration";
	const sent = [];
	const container = document.getElementById("root");
	container.innerHTML = "";
	root = createRoot(container);

	try {
		mod.useConversationInputStore.getState().clearComposer(convId);
		await act(async () => {
			root.render(
				h(
					mod.QueryClientProvider,
					{ client },
					h(mod.MessageInput, {
						isLoading: false,
						conversationId: convId,
						messages: [{ id: "m0", role: "system", timestamp: new Date(0) }],
						onSendMessage: async (
							payload,
							attachments,
							onEcho,
							rawTypedText,
						) => {
							sent.push({ payload, attachments, rawTypedText });
							onEcho?.();
							return true;
						},
					}),
				),
			);
		});
		await settle();

		const textarea = container.querySelector('textarea[aria-label="Message"]');
		assert.ok(textarea, "composer textarea mounted");

		// User types prose, moves cursor mid-sentence, then blurs (simulating selecting transcript text).
		await act(async () => {
			textarea.focus();
			setTextareaValue(textarea, "Start end", 5);
			document.dispatchEvent(new window.Event("selectionchange"));
			textarea.dispatchEvent(
				new window.FocusEvent("focusout", { bubbles: true }),
			);
		});
		await settle();

		// First quote inserts at tracked offset 5 (between "Start" and " end").
		await act(async () => {
			mod.insertQuoteIntoComposer(convId, {
				text: "first highlighted passage",
				sourceRecordId: "a1",
			});
		});
		await settle();

		const m1 = mod.formatQuoteMarker(1, "first highlighted passage");
		assert.equal(textarea.value, `Start ${m1} end`);
		assert.equal(document.activeElement, textarea, "focus returns to textarea");
		// No legacy ReplyPreview above the box for indexed inline quotes.
		assert.equal(container.querySelector("[data-reply-chip-remove]"), null);
		// Live inline quote chip mounted with remove control.
		const removeButtons1 = container.querySelectorAll(
			"[data-quote-chip-remove]",
		);
		assert.equal(removeButtons1.length, 1);

		// Move caret to end and insert a second quote.
		await act(async () => {
			textarea.setSelectionRange(textarea.value.length, textarea.value.length);
			document.dispatchEvent(new window.Event("selectionchange"));
			textarea.dispatchEvent(
				new window.FocusEvent("focusout", { bubbles: true }),
			);
		});
		await settle();
		await act(async () => {
			mod.insertQuoteIntoComposer(convId, {
				text: "second highlighted passage",
				sourceRecordId: "a2",
			});
		});
		await settle();

		const m2 = mod.formatQuoteMarker(2, "second highlighted passage");
		assert.equal(textarea.value, `Start ${m1} end ${m2} `);

		// Undo (`Cmd+Z`) reverts the second quote insert; Redo (`Cmd+Shift+Z`) brings it back.
		await act(async () => {
			textarea.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "z",
					metaKey: true,
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		await settle();
		assert.equal(textarea.value, `Start ${m1} end`);

		await act(async () => {
			textarea.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "z",
					metaKey: true,
					shiftKey: true,
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		await settle();
		assert.equal(textarea.value, `Start ${m1} end ${m2} `);

		// Atomic Backspace right after `m2` deletes the whole second marker in one press.
		const m2End = textarea.value.indexOf(m2) + m2.length;
		await act(async () => {
			textarea.setSelectionRange(m2End, m2End);
			textarea.dispatchEvent(new window.Event("select", { bubbles: true }));
		});
		await settle();
		await act(async () => {
			textarea.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "Backspace",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		await settle();
		assert.equal(textarea.value, `Start ${m1} end `);

		// Undo restores `m2` so we can submit BOTH interleaved quotes.
		await act(async () => {
			textarea.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "z",
					metaKey: true,
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		await settle();
		assert.equal(textarea.value, `Start ${m1} end ${m2} `);

		// Submit via Enter and verify interleaved `<reply-to>` wire payload + stripped 4th arg.
		await act(async () => {
			textarea.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "Enter",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		await settle();
		assert.equal(sent.length, 1);
		assert.equal(
			sent[0].payload,
			"Start <reply-to>first highlighted passage</reply-to> end <reply-to>second highlighted passage</reply-to>",
		);
		assert.equal(sent[0].rawTypedText, "Start end");

		// Re-insert one quote and test the chip `×` button removes it & returns focus.
		await act(async () => {
			mod.insertQuoteIntoComposer(convId, { text: "clear me via x" });
		});
		await settle();
		const xBtn = container.querySelector("[data-quote-chip-remove]");
		assert.ok(xBtn, "inline quote remove button mounted");
		await act(async () => {
			xBtn.click();
		});
		await settle();
		assert.equal(textarea.value, "");
		assert.equal(
			document.activeElement,
			textarea,
			"focus returned after chip clear",
		);

		// Legacy unindexed reply still renders `<ReplyPreview>` above the box.
		await act(async () => {
			mod.useConversationInputStore
				.getState()
				.addReply(convId, { id: "legacy-1", text: "legacy reply text" });
		});
		await settle();
		assert.ok(
			container.querySelector("[data-reply-chip-remove]"),
			"legacy unindexed reply renders ReplyPreview",
		);
	} finally {
		restoreRects();
		root.unmount();
		root = undefined;
	}
});

test("MarkdownRenderer and UserRow render inline QuoteChips and block spoofed #lo-quote links", async () => {
	const container = document.getElementById("root");
	container.innerHTML = "";
	root = createRoot(container);

	try {
		// Anti-spoofing check in MarkdownRenderer directly.
		const spoofContent =
			'Real [sneaky](#lo-quote/0 "fake") and [other](#lo-quote/99) links.';
		await act(async () => {
			root.render(
				h(mod.MarkdownRenderer, {
					content: spoofContent,
					credentialCitations: true,
				}),
			);
		});
		await settle();
		assert.equal(
			container.querySelectorAll("[data-lo-quote-chip]").length,
			0,
			"hand-typed #lo-quote links must never render as QuoteChips",
		);
		assert.equal(container.querySelectorAll("a").length, 2);

		// Real interleaved user turn rendered through CanonicalTranscript (UserRow).
		const records = [
			{
				kind: "user",
				id: "u-inline",
				ts: 1_760_000_000_000,
				text: "Regarding <reply-to>first full quoted text</reply-to> please fix, and <reply-to>second full quoted text</reply-to> looks good.",
				images: [],
			},
		];
		const transcript = {
			records,
			index: new Map(records.map((r, i) => [r.id, i])),
		};
		await act(async () => {
			root.render(
				h(
					mod.QueryClientProvider,
					{ client },
					h(mod.CanonicalTranscript, {
						transcript,
						frontend: null,
						gate: null,
						waiting: false,
						starting: false,
						loadingOlder: false,
						onLoadOlder: async () => true,
						containerRef: { current: null },
						isSmallView: false,
						status: "live",
						failure: null,
						awaitingHydration: false,
						conversationId: "conv-transcript",
						onReconnect: () => {},
					}),
				),
			);
		});
		await settle();

		const chips = container.querySelectorAll('[data-lo-quote-chip="inline"]');
		assert.equal(chips.length, 2, "two inline QuoteChips rendered in UserRow");
		assert.equal(chips[0].getAttribute("title"), "first full quoted text");
		assert.equal(chips[1].getAttribute("title"), "second full quoted text");
		assert.ok(
			chips[0]
				.querySelector(".sr-only")
				?.textContent?.includes("first full quoted text"),
			"screen-reader text carries full quote",
		);
		// No raw `<reply-to>` tags leaked into visible text.
		assert.equal(container.textContent.includes("<reply-to>"), false);
	} finally {
		root.unmount();
		root = undefined;
	}
});
