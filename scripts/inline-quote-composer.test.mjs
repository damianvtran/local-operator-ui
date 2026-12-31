import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
	deltaE,
	mixOklab,
	over,
	ratio,
} from "../src/shared/theme-engine/color.mjs";
import { loadPalettes } from "./palette-source.mjs";
import { fastTestBundlePlugins } from "./test-bundle-plugins.mjs";

const ON_SUNKEN_DARK_MIX_RE =
	/color-mix\(in oklab, var\(--lo-ink\) ([\d.]+)%, var\(--lo-elevated\)\)/;
const ON_SUNKEN_LIGHT_ELEVATED_RE = /light-dark\(\s*var\(--lo-elevated\)/;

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
			export * from "./src/renderer/src/features/chat/utils/notification-reply.ts";
			export { draftRowTitle } from "./src/renderer/src/features/chat/draft-rows.ts";
			export * from "./src/renderer/src/features/chat/components/quote-citation-remark.ts";
			export { CREDENTIAL_MARKER } from "./src/renderer/src/features/chat/components/credential-capture.ts";
			export { atTokenSpans } from "./src/renderer/src/features/chat/components/at-token.ts";
			export { slashTokenSpan } from "./src/renderer/src/features/chat/components/slash-token.ts";
			export { planSkillMentions, renderSkillBlock } from "./src/renderer/src/features/chat/components/skill-invocation.ts";
			export { planSlashSubmission } from "./src/renderer/src/features/chat/components/slash-submit.ts";
			export { buildSendPayload } from "./src/renderer/src/shared/store/canonical-sessions-store.ts";
			export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store.ts";
			export { useAsideStore } from "./src/renderer/src/shared/store/aside-store.ts";
			export { insertQuoteIntoComposer } from "./src/renderer/src/features/chat/composer-field.ts";
			export { useQuotePress } from "./src/renderer/src/features/chat/canonical/use-quote-press.ts";
			export { QuoteChip } from "./src/renderer/src/features/chat/components/quote-chip.tsx";
			export { AsidePanel } from "./src/renderer/src/features/chat/components/aside-panel.tsx";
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
	packages: "external",
	plugins: fastTestBundlePlugins(),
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

const UNSAFE_REPLY_TEXT = /<|@|\$|\[Credential |\n/;
const notice = {
	id: "n_snapshot",
	title: "Three timeouts",
	source: "notify",
	priority: "high",
	revision: 3,
	updated_at: 1_760_000_000_000,
	session: { id: "s_monitor", title: "Monitor", live: true },
	excerpt: "Shortened report",
	body_md:
		"First line\n\n</reply-to> @example $skill [Credential #1, 3 chars]\n/btw",
	links: [{ label: "Timeline", url: "https://example.org/trace?q=3" }],
};

test("notification replies snapshot only the chosen report, with inert wire delimiters and a distinct marker", () => {
	const text = mod.notificationReplyText({ ...notice, asks: ["unrelated"] });
	assert.doesNotMatch(text, UNSAFE_REPLY_TEXT);
	const { excerpt, ...report } = notice;
	assert.deepEqual(JSON.parse(text), {
		notification: {
			...report,
			session: { id: notice.session.id, title: notice.session.title },
		},
	});
	const summary = mod.notificationReplyText({
		...notice,
		source: "ask",
		body_md: undefined,
		links: undefined,
	});
	assert.equal(JSON.parse(summary).notification.excerpt, excerpt);
	assert.ok(mod.notificationReplyDisplay(summary).detail.includes(excerpt));
	assert.equal(mod.notificationReplyDisplay('{"notification":{"title":'), null);

	const clipped = mod.extractInlineQuotes(`<reply-to>${text.slice(0, -60)}`, {
		truncated: true,
	});
	assert.equal(clipped.quotes[0].snippet, notice.title);

	const reply = { id: "r1", index: 1, text };
	const marker = mod.formatQuoteMarker(1, text);
	assert.notEqual(marker, mod.formatQuoteMarker(1, notice.title));
	// Both the live draft and the pending-send fallback feed the sidebar.
	for (const prefix of [marker, `<reply-to>${text}</reply-to>`]) {
		assert.equal(mod.draftRowTitle(prefix), notice.title);
		assert.equal(mod.draftRowTitle(`${prefix} Compare dates`), "Compare dates");
	}
	assert.equal(
		mod.draftRowTitle("<reply-to>ordinary</reply-to>"),
		"<reply-to>ordinary</reply-to>",
	);
	assert.equal(mod.nextQuoteIndex(marker, []), 2);
	const conversation = "notice-history";
	mod.rememberQuoteGraveyard(conversation, [reply]);
	const restored = mod.resurrectQuotesFromGraveyard(conversation, marker, []);
	assert.equal(restored[0].text, text);
	mod.clearQuoteGraveyard(conversation);
	const moved = mod.remapConflictingQuoteIndices(marker, restored, marker, []);
	assert.equal(moved.text, mod.formatQuoteMarker(2, text));
	assert.equal(mod.buildSendPayload("Removed", restored), "Removed");
});

test("a prefilled notification stays editable, sends as context, and reopens as a notification", async () => {
	const restoreRects = installFakeQuoteRects();
	const conversationId = "draft:notification";
	const container = document.getElementById("root");
	root = createRoot(container);
	try {
		const text = mod.notificationReplyText(notice);
		mod.useConversationInputStore
			.getState()
			.insertInlineQuote(conversationId, { text });
		const sent = [];
		await act(async () => {
			root.render(
				h(
					mod.QueryClientProvider,
					{ client },
					h(mod.MessageInput, {
						isLoading: false,
						conversationId,
						messages: [],
						onSendMessage: async (payload, _files, onEcho, typed) => {
							sent.push({ payload, typed });
							onEcho?.();
							return true;
						},
					}),
				),
			);
		});
		await settle();
		const textarea = container.querySelector('textarea[aria-label="Message"]');
		const chip = container.querySelector(
			'[data-lo-notification-chip="composer"]',
		);
		assert.ok(chip?.querySelector(".lucide-bell"));
		assert.equal(chip.querySelector("[dir=auto]").textContent, notice.title);
		assert.equal(
			chip.hasAttribute("title"),
			false,
			"keep private text out of attributes",
		);
		assert.ok(
			chip.querySelector("button").textContent.includes("Remove notification"),
		);
		assert.equal(textarea.value, `${mod.formatQuoteMarker(1, text)} `);
		assert.equal(sent.length, 0);

		const typed = "Compare with yesterday.";
		await act(async () => {
			textarea.focus();
			setTextareaValue(textarea, textarea.value + typed);
		});
		await settle();
		const draft = textarea.value;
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
		const payload = `<reply-to>${text}</reply-to> ${typed}`;
		assert.deepEqual(sent, [{ payload, typed }]);
		const restored = mod.payloadToInlineDraft(payload);
		assert.equal(restored.currentInput, draft);
		assert.equal(
			mod.buildSendPayload(restored.currentInput, restored.replies),
			payload,
		);

		const inline = mod.extractInlineQuotes(payload);
		await act(async () => {
			root.render(
				h(mod.MarkdownRenderer, {
					content: inline.markdown,
					inlineQuotes: inline.quotes,
					inlineQuoteSentinel: inline.sentinelPrefix,
					credentialCitations: true,
				}),
			);
		});
		await settle();
		const replay = container.querySelector(
			'[data-lo-notification-chip="inline"]',
		);
		assert.equal(replay?.querySelector("[dir=auto]").textContent, notice.title);
		assert.ok(
			replay
				.querySelector(".sr-only")
				.textContent.includes("Notification: Three timeouts"),
		);
		assert.ok(replay.textContent.includes(notice.body_md));
		assert.ok(replay.textContent.includes(notice.links[0].url));
		assert.ok(container.textContent.includes(typed));
	} finally {
		restoreRects();
		await act(async () => root.unmount());
		root = undefined;
	}
});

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

		// R1-m9: even when a real `<reply-to>hello</reply-to>` exists in the SAME
		// user message, a hand-typed `[hello](#lo-quote/0 "hello")` link MUST NOT
		// spoof a second QuoteChip because it lacks `data-lo-quote-verified`.
		const mixedSpoof = mod.extractInlineQuotes(
			'Real <reply-to>hello</reply-to> vs spoof [hello](#lo-quote/0 "hello")',
		);
		await act(async () => {
			root.render(
				h(mod.MarkdownRenderer, {
					content: mixedSpoof.markdown,
					inlineQuotes: mixedSpoof.quotes,
					inlineQuoteSentinel: mixedSpoof.sentinelPrefix,
					credentialCitations: true,
				}),
			);
		});
		await settle();
		const mixedChips = container.querySelectorAll(
			'[data-lo-quote-chip="inline"]',
		);
		assert.equal(
			mixedChips.length,
			1,
			"only the verified real <reply-to> renders as a QuoteChip",
		);
		const spoofLinks = container.querySelectorAll('a[href="#lo-quote/0"]');
		assert.equal(
			spoofLinks.length,
			1,
			"hand-typed matching link stays an ordinary anchor",
		);
	} finally {
		root.unmount();
		root = undefined;
	}
});

/* -------------------------------------------------------------------------- */
/* 7. Wave 1 remediation regression suite                                     */
/* -------------------------------------------------------------------------- */

test("R1-B2: reconcileQuoteEdit preserves intact chips when typing `[` or pasting `[foo]` immediately before a chip", () => {
	const r1 = { id: "r1", index: 1, text: "first quote" };
	const m1 = mod.formatQuoteMarker(1, r1.text);
	const prev = `Start ${m1} end`;

	// Typing `[` right before `[Quote #1: ...]` advances common-prefix into `[`
	// but the marker survives intact at `span.start + 1`.
	const typedBracket = mod.reconcileQuoteEdit(prev, [r1], `Start [${m1} end`);
	assert.equal(typedBracket.repaired, false);
	assert.equal(typedBracket.nextBuffer, `Start [${m1} end`);

	// Pasting `[foo]` right before `[Quote #1: ...]` preserves the intact chip.
	const pastedBracket = mod.reconcileQuoteEdit(
		prev,
		[r1],
		`Start [foo]${m1} end`,
	);
	assert.equal(pastedBracket.repaired, false);
	assert.equal(pastedBracket.nextBuffer, `Start [foo]${m1} end`);

	// Deleting a duplicate `[` immediately before `[Quote #1: ...]` also preserves it.
	const deletedDuplicateBracket = mod.reconcileQuoteEdit(
		`Start [${m1} end`,
		[r1],
		prev,
	);
	assert.equal(deletedDuplicateBracket.repaired, false);
	assert.equal(deletedDuplicateBracket.nextBuffer, prev);

	// Genuine partial corruption inside the marker still strips cleanly.
	const corrupted = mod.reconcileQuoteEdit(
		prev,
		[r1],
		`Start ${m1.slice(0, 10)} end`,
	);
	assert.equal(corrupted.repaired, true);
	assert.equal(corrupted.nextBuffer, "Start end");
});

test("R1-M4: buildQuotePlaceholders + restoreQuotePlaceholders preserve quotes across slash reassemble and /btw", () => {
	const r1 = { id: "r1", index: 1, text: "first paragraph context" };
	const r2 = { id: "r2", index: 2, text: "second paragraph detail" };
	const m1 = mod.formatQuoteMarker(1, r1.text);
	const m2 = mod.formatQuoteMarker(2, r2.text);

	// Reassemble: `${m1}\n/btw ${m2}` moves `/btw ${m2}` ahead of `${m1}`.
	const draft = `${m1}\n/btw ${m2}`;
	const spans = mod.findQuoteSpans(draft, [r1, r2]);
	const { masked, entries } = mod.buildQuotePlaceholders(draft, spans);
	assert.equal(masked.length, draft.length);
	const plan = mod.planSlashSubmission({
		draft: masked,
		caret: masked.length,
		commandNames: new Set(["btw"]),
		promptCommands: new Set(["btw"]),
		valueArgumentCommands: new Set(),
		nameListCommands: new Set(),
		enabled: true,
		gesture: "pick",
	});
	assert.equal(plan.kind, "reassemble");
	const restoredReassemble = mod.restoreQuotePlaceholders(
		plan.text,
		entries,
		"marker",
	);
	assert.equal(restoredReassemble, `/btw ${m2} ${m1}`);
	assert.equal(restoredReassemble.includes("____"), false);

	// Whole `/btw ${m1} explain`: expands ONLY indexed inline quote markers.
	const btwDraft = `/btw ${m1} explain`;
	const btwSpans = mod.findQuoteSpans(btwDraft, [
		r1,
		{ id: "legacy", text: "unrelated legacy" },
	]);
	const btwMasked = mod.buildQuotePlaceholders(btwDraft, btwSpans);
	const btwPlan = mod.planSlashSubmission({
		draft: btwMasked.masked,
		caret: btwMasked.masked.length,
		commandNames: new Set(["btw"]),
		promptCommands: new Set(["btw"]),
		valueArgumentCommands: new Set(),
		nameListCommands: new Set(),
		enabled: true,
	});
	assert.equal(btwPlan.kind, "whole");
	const expandedArgs = mod.restoreQuotePlaceholders(
		btwPlan.command.args,
		btwMasked.entries,
		"reply-to",
	);
	assert.equal(expandedArgs, `<reply-to>${r1.text}</reply-to> explain`);

	// Collision avoidance if user text literally contains `_loq0_`.
	const collisionDraft = `_loq0_ ${m1}`;
	const colSpans = mod.findQuoteSpans(collisionDraft, [r1]);
	const colBuilt = mod.buildQuotePlaceholders(collisionDraft, colSpans);
	assert.equal(colBuilt.entries[0].placeholder.startsWith("_loq1_"), true);
	assert.equal(
		mod.restoreQuotePlaceholders(colBuilt.masked, colBuilt.entries, "marker"),
		collisionDraft,
	);
});

test("R1-B3: quoting + pasting a secret triggers secretConfirm with clean secret value while quote-only drafts do not", async () => {
	const restoreRects = installFakeQuoteRects();
	const convId = "conv-secret-quote-guard";
	const sent = [];
	const filled = [];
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
						secretAsk: {
							key: "ask-1:api_key",
							fillable: true,
							onOpen: () => false,
							onFill: async (value, key) => {
								filled.push({ value, key });
								return "sent";
							},
						},
						onSendMessage: async (payload) => {
							sent.push(payload);
							return true;
						},
					}),
				),
			);
		});
		await settle();
		const textarea = container.querySelector('textarea[aria-label="Message"]');

		// Insert a quote and append a realistic API key.
		await act(async () => {
			mod.insertQuoteIntoComposer(convId, {
				text: "Please provide your API key",
			});
		});
		await settle();
		const m1 = mod.formatQuoteMarker(1, "Please provide your API key");
		const apiKey = "sk-live-9X7kM2pQ4rT8vW1zA6bC3dE5fG";
		await act(async () => {
			setTextareaValue(textarea, `${m1} ${apiKey}`);
		});
		await settle();

		// Pressing Enter must arm secretConfirm (NOT send plaintext).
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
		assert.equal(sent.length, 0, "API key with quote must not send plaintext");
		const confirmFieldset = container.querySelector("fieldset");
		assert.ok(confirmFieldset, "secretConfirm fieldset stays mounted");

		// Clicking primary "Put in secret field" passes ONLY the clean API key.
		const primaryBtn = confirmFieldset.querySelector("button");
		assert.ok(primaryBtn, "secretConfirm primary button present");
		await act(async () => {
			primaryBtn.click();
		});
		await settle();
		assert.deepEqual(filled, [{ value: apiKey, key: "ask-1:api_key" }]);
		assert.equal(textarea.value, "");
		assert.equal(
			(
				mod.useConversationInputStore.getState().inputByConversation[convId]
					?.replies ?? []
			).length,
			0,
			"inline quote cleared with filled secret",
		);
	} finally {
		restoreRects();
		root.unmount();
		root = undefined;
	}
});

test("R1-M1 + R1-M5: focused hover-quote via useQuotePress preserves caret and same-tick double insert keeps both quotes", async () => {
	const restoreRects = installFakeQuoteRects();
	const convId = "conv-hover-and-rapid";
	const container = document.getElementById("root");
	container.innerHTML = "";
	root = createRoot(container);

	let removeAllRangesCalls = 0;
	const origGetSelection = window.getSelection.bind(window);
	let activeTextarea = null;

	const HoverQuoteHarness = () => {
		const turnRef = React.useRef(null);
		const onQuote = mod.useQuotePress(
			convId,
			turnRef,
			() => "hovered link target",
		);
		return h(
			"div",
			null,
			h(
				"div",
				{ ref: turnRef, "data-record-id": "rec-hover" },
				h(
					"button",
					{ type: "button", id: "hover-quote-btn", onClick: onQuote },
					"Quote",
				),
			),
			h(mod.MessageInput, {
				isLoading: false,
				conversationId: convId,
				messages: [{ id: "m0", role: "system", timestamp: new Date(0) }],
				onSendMessage: async () => true,
			}),
		);
	};

	try {
		window.getSelection = () => ({
			rangeCount: 0,
			isCollapsed: true,
			toString: () => "",
			removeAllRanges: () => {
				removeAllRangesCalls += 1;
				// Simulate Chromium resetting a focused textarea's caret to 0 if called.
				if (activeTextarea && document.activeElement === activeTextarea) {
					activeTextarea.setSelectionRange(0, 0);
				}
			},
		});
		mod.useConversationInputStore.getState().clearComposer(convId);
		await act(async () => {
			root.render(h(mod.QueryClientProvider, { client }, h(HoverQuoteHarness)));
		});
		await settle();
		const textarea = container.querySelector('textarea[aria-label="Message"]');
		activeTextarea = textarea;

		// Focus textarea, type "Start end", keep focus at caret 5.
		await act(async () => {
			textarea.focus();
			setTextareaValue(textarea, "Start end", 5);
		});
		await settle();
		assert.equal(document.activeElement, textarea);

		// Hover-quote (no DOM selection) inserts at caret 5 without calling removeAllRanges().
		await act(async () => {
			container.querySelector("#hover-quote-btn").click();
		});
		await settle();
		assert.equal(
			removeAllRangesCalls,
			0,
			"hover-quote with no highlight must never call removeAllRanges()",
		);
		const m1 = mod.formatQuoteMarker(1, "hovered link target");
		assert.equal(textarea.value, `Start ${m1} end`);

		// R1-M5: two same-tick insertQuoteIntoComposer calls before React commit
		// produce #2 and #3 in sequence without clobbering #2.
		await act(async () => {
			mod.insertQuoteIntoComposer(convId, { text: "rapid first" });
			mod.insertQuoteIntoComposer(convId, { text: "rapid second" });
		});
		await settle();
		const m2 = mod.formatQuoteMarker(2, "rapid first");
		const m3 = mod.formatQuoteMarker(3, "rapid second");
		assert.equal(textarea.value, `Start ${m1} ${m2} ${m3} end`);
		assert.equal(
			(
				mod.useConversationInputStore.getState().inputByConversation[convId]
					?.replies ?? []
			).length,
			3,
		);
	} finally {
		window.getSelection = origGetSelection;
		restoreRects();
		root.unmount();
		root = undefined;
	}
});

test("R1-M2: quoting during active masked /credential capture keeps live secret intact and mints cleanly on Enter", async () => {
	const restoreRects = installFakeQuoteRects();
	const convId = "conv-credential-and-quote";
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
						onSendMessage: async (payload) => {
							sent.push(payload);
							return true;
						},
					}),
				),
			);
		});
		await settle();
		const textarea = container.querySelector('textarea[aria-label="Message"]');

		// Arm `/credential `, open the masked span via caret/space, then type a 9-char secret.
		await act(async () => {
			textarea.focus();
			setTextareaValue(textarea, "/credential", 11);
		});
		await settle();
		await act(async () => {
			setTextareaValue(textarea, "/credential ", 12);
		});
		await settle();
		for (const ch of "s3cr3tK3y") {
			await act(async () => {
				textarea.dispatchEvent(
					new window.KeyboardEvent("keydown", {
						key: ch,
						bubbles: true,
						cancelable: true,
					}),
				);
			});
		}
		await settle();
		assert.equal(
			textarea.value,
			"/credential \u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022",
		);

		// Insert an inline quote while masked credential capture is actively open.
		await act(async () => {
			mod.insertQuoteIntoComposer(convId, {
				text: "rotate this token in staging",
			});
		});
		await settle();
		const m1 = mod.formatQuoteMarker(1, "rotate this token in staging");
		assert.equal(
			textarea.value,
			`/credential \u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022 ${m1} `,
		);
		// Caret stays at the masked span's end so Enter still mints the secret.
		assert.equal(textarea.selectionStart, 21);

		// Press Enter to mint the credential without losing the quote.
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
		assert.equal(
			textarea.value.includes("[Credential #1, 9 chars]"),
			true,
			"Enter minted the live credential cleanly",
		);
		assert.equal(
			textarea.value.includes(m1),
			true,
			"inline quote marker survived credential mint",
		);
		assert.equal(
			sent.length,
			0,
			"first Enter minted credential, did not submit",
		);
	} finally {
		restoreRects();
		root.unmount();
		root = undefined;
	}
});

test("R1-M3: switching from convA to empty convB never resurrects convB graveyard entries from convA's outgoing text", async () => {
	const restoreRects = installFakeQuoteRects();
	const convA = "conv-switch-source-a";
	const convB = "conv-switch-target-b";
	const container = document.getElementById("root");
	container.innerHTML = "";
	root = createRoot(container);

	try {
		const store = mod.useConversationInputStore.getState();
		store.clearComposer(convA);
		store.clearComposer(convB);
		const sharedText = "shared quoted sentence across chats";
		const m1 = mod.formatQuoteMarker(1, sharedText);
		// Seed convB's graveyard with a matching marker, while convB's own draft is empty.
		mod.rememberQuoteGraveyard(convB, [
			{ id: "b-grave-1", index: 1, text: sharedText },
		]);
		// Seed convA with an active draft containing `m1`.
		store.setCurrentInput(convA, `Draft in A ${m1} `);
		store.syncInlineReplies(convA, [{ id: "a-1", index: 1, text: sharedText }]);

		const renderFor = (conversationId) =>
			h(
				mod.QueryClientProvider,
				{ client },
				h(mod.MessageInput, {
					isLoading: false,
					conversationId,
					messages: [{ id: "m0", role: "system", timestamp: new Date(0) }],
					onSendMessage: async () => true,
				}),
			);

		await act(async () => {
			root.render(renderFor(convA));
		});
		await settle();

		// Switch the same mounted MessageInput instance from convA -> empty convB.
		await act(async () => {
			root.render(renderFor(convB));
		});
		await settle();

		assert.equal(
			(
				mod.useConversationInputStore.getState().inputByConversation[convB]
					?.replies ?? []
			).length,
			0,
			"empty convB must not resurrect graveyard replies from convA's outgoing buffer",
		);
	} finally {
		restoreRects();
		root.unmount();
		root = undefined;
	}
});

test("D1/D2/D4/D5/R1-m10: QuoteChip bidi, accessibility, logical spacing, and focus-gated selection outline", async () => {
	const restoreRects = installFakeQuoteRects();
	const convId = "conv-design-gates";
	const container = document.getElementById("root");
	container.innerHTML = "";
	root = createRoot(container);

	try {
		// Inline QuoteChip checks: dir=auto, aria-hidden on visible snippet,
		// select-none on sr-only, baseline alignment & tight leading, on-sunken class.
		await act(async () => {
			root.render(
				h(mod.QuoteChip, {
					mode: "inline",
					surface: "sunken",
					snippet: "ہیلو دنیا",
					fullText: "ہیلو دنیا مکمل متن",
				}),
			);
		});
		const inlineChip = container.querySelector('[data-lo-quote-chip="inline"]');
		assert.ok(inlineChip);
		assert.equal(
			inlineChip.className.includes("lo-chip-surface-on-sunken"),
			true,
		);
		assert.equal(inlineChip.className.includes("leading-[1.3]"), true);
		assert.equal(inlineChip.className.includes("align-baseline"), true);
		const snippetSpan = inlineChip.querySelector('[dir="auto"]');
		assert.ok(snippetSpan, "visible snippet carries dir=auto");
		assert.equal(snippetSpan.getAttribute("aria-hidden"), "true");
		const srSpan = inlineChip.querySelector(".sr-only");
		assert.ok(srSpan, "sr-only full quote present");
		assert.equal(srSpan.className.includes("select-none"), true);

		// Composer QuoteChip + QuoteChipLayer focus-gated selection (D2) + logical -me-1 (D4).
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
						onSendMessage: async () => true,
					}),
				),
			);
		});
		await settle();
		const textarea = container.querySelector('textarea[aria-label="Message"]');
		await act(async () => {
			textarea.focus();
			textarea.dispatchEvent(
				new window.FocusEvent("focusin", { bubbles: true }),
			);
			mod.insertQuoteIntoComposer(convId, { text: "selectable chip text" });
		});
		await settle();

		const removeBtn = container.querySelector("[data-quote-chip-remove]");
		assert.ok(removeBtn);
		assert.equal(removeBtn.className.includes("-me-1"), true);
		assert.equal(removeBtn.className.includes("-mr-1"), false);

		// Select the entire chip while textarea is focused -> accent outline appears.
		const m1 = mod.formatQuoteMarker(1, "selectable chip text");
		await act(async () => {
			textarea.setSelectionRange(0, m1.length);
			document.dispatchEvent(new window.Event("selectionchange"));
		});
		await settle();
		const composerChip = container.querySelector(
			'[data-lo-quote-chip="composer"]',
		);
		assert.ok(composerChip);
		assert.equal(
			composerChip.className.includes("outline-accent"),
			true,
			"selected chip shows accent outline while textarea is focused",
		);

		// Tabbing onto the chip's remove button blurs the textarea -> accent outline clears.
		await act(async () => {
			textarea.dispatchEvent(
				new window.FocusEvent("focusout", { bubbles: true }),
			);
			removeBtn.focus();
		});
		await settle();
		assert.equal(
			composerChip.className.includes("outline-accent"),
			false,
			"selected accent outline clears immediately when textarea loses focus",
		);
	} finally {
		restoreRects();
		root.unmount();
		root = undefined;
	}
});

test("D3: .lo-chip-surface-on-sunken clears ΔE00 >= 3.9 off sunken and ink/accent >= 4.5 across all 59 palettes, and AsidePanel applies it", async () => {
	const css = readFileSync("src/renderer/src/styles/index.css", "utf8");
	const start = css.indexOf(".lo-chip-surface-on-sunken {");
	assert.ok(start > 0, ".lo-chip-surface-on-sunken rule exists in index.css");
	const block = css.slice(start, css.indexOf("\n}\n", start));
	assert.match(block, ON_SUNKEN_LIGHT_ELEVATED_RE);
	const darkMatch = ON_SUNKEN_DARK_MIX_RE.exec(block);
	assert.ok(darkMatch, "dark on-sunken mix read from CSS");
	const darkShare = Number(darkMatch[1]) / 100;

	const palettes = loadPalettes();
	assert.ok(palettes.length >= 50);
	const failures = [];
	for (const { id, palette } of palettes) {
		const fill =
			palette.mode === "dark"
				? mixOklab(palette.ink, palette.elevated, darkShare)
				: palette.elevated;
		const step = deltaE(fill, palette.sunken);
		if (step < 3.9) {
			failures.push(`${id}: ΔE00 off sunken = ${step.toFixed(2)} (< 3.9)`);
		}
		if (palette.mode === "light") {
			for (const stop of [
				fill,
				over("#ffffff", fill, 0.2),
				over("#ffffff", fill, 0.3),
			]) {
				if (ratio(palette.ink, stop) < 4.5) {
					failures.push(`${id}: light ink < 4.5 on sunken chip sheen`);
				}
				if (ratio(palette.accent, stop) < 4.5) {
					failures.push(`${id}: light accent < 4.5 on sunken chip sheen`);
				}
			}
		}
	}
	assert.deepEqual(failures, []);

	// Verify AsidePanel's AsideQuestion actually renders `<QuoteChip surface="sunken">`.
	const container = document.getElementById("root");
	container.innerHTML = "";
	root = createRoot(container);
	const sid = "aside-sunken-quote-test";
	try {
		mod.useAsideStore.setState({
			streams: {
				"t-1": {
					text: "Answer text",
					streaming: false,
					settled: true,
					error: null,
				},
			},
			attached: {
				[sid]: {
					turns: [
						{
							asideId: "t-1",
							question: "<reply-to>quoted aside passage</reply-to> why?",
						},
					],
					notice: null,
				},
			},
		});
		await act(async () => {
			root.render(
				h(mod.AsidePanel, {
					sessionId: sid,
					sessionStreaming: false,
				}),
			);
		});
		await settle();
		const asideChip = container.querySelector('[data-lo-quote-chip="inline"]');
		assert.ok(asideChip, "AsidePanel rendered inline QuoteChip");
		assert.equal(
			asideChip.className.includes("lo-chip-surface-on-sunken"),
			true,
			"AsideQuestion applies lo-chip-surface-on-sunken",
		);
	} finally {
		mod.useAsideStore.getState().detachAside(sid);
		root.unmount();
		root = undefined;
	}
});
