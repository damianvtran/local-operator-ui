import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Render the production body in place: the host otherwise portals it out of
// server markup. The stories supply routed replies without starting a session.
const bundle = await build({
	stdin: {
		contents: `
			export { ContextPanel } from "./src/renderer/src/features/chat/pickers/panels/context-panel.tsx";
			export { lastCacheRead } from "./src/renderer/src/features/chat/pickers/panels/context-model.ts";
			export * as stories from "./src/renderer/src/features/chat/pickers/panels/context-panel.stories.tsx";
			export { setLocale, t } from "@shared/i18n";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "cjs",
	write: false,
	packages: "external",
	external: ["../picker-host", "../use-picker-backend"],
	tsconfig: "tsconfig.app.json",
	alias: { "@shared": "./src/renderer/src/shared" },
	loader: { ".css": "empty" },
});
const require = createRequire(import.meta.url);
const mod = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
	(id) => {
		if (id === "../picker-host") return { PickerHost: ({ body }) => body };
		if (id === "../use-picker-backend") return {};
		return require(id);
	},
	mod,
	mod.exports,
);
const { ContextPanel, lastCacheRead, stories, setLocale, t } = mod.exports;
setLocale("en");
const render = (props) =>
	JSDOM.fragment(renderToStaticMarkup(createElement(ContextPanel, props)));
const cacheSection = (body) =>
	[...body.querySelectorAll("section")].find(
		(section) =>
			section.querySelector("h3").textContent ===
			t("ui.chat.pickers.context_panel.last_cache_read"),
	);
const values = (section) =>
	[...section.querySelectorAll("p")].map((p) => p.textContent);
const { frontend, outcome } = stories.Populated.args;
const receipt = frontend.last_usage;
const countOnly = { read: 193_900, total: null, fraction: null };

test("direct and folded replies use the final call, not the turn, estimate or limit", () => {
	for (const story of [stories.Populated, stories.Dense]) {
		const body = render(story.args);
		const cache = cacheSection(body);
		assert.ok(body.textContent.includes("~205.7k / 872k (23.6%)"));
		const stats = values(cache);
		for (const text of [
			"Cache hit rate",
			"97%",
			"of context from cache",
			"Tokens read",
			"193.9k / 199.4k",
		]) {
			assert.ok(stats.includes(text), `Missing ${text} in ${stats}`);
		}
		assert.equal(
			cache.querySelector("[style]").style.width,
			`${(193_900 / 199_400) * 100}%`,
		);
	}
});

test("the rate and both counts follow the locale", (ctx) => {
	setLocale("fr");
	ctx.after(() => setLocale("en"));
	const cache = cacheSection(render(stories.Populated.args));
	assert.ok(
		cache.textContent.includes(
			t("ui.chat.pickers.session_panel.cache_hit_rate"),
		),
	);
	assert.ok(cache.textContent.includes("97\u00a0%"));
	assert.ok(cache.textContent.includes("193,9k / 199,4k"));
});

test("a measured miss is 0%, a full hit is 100%, no receipt is not a miss", () => {
	const miss = cacheSection(render(stories.MeasuredMiss.args));
	assert.ok(values(miss).includes("0%"));
	assert.ok(miss.textContent.includes("0 / 199.4k"));
	const full = cacheSection(
		render({
			...stories.Populated.args,
			frontend: {
				...frontend,
				context_tokens: 193_900,
				last_usage: {
					...receipt,
					context_tokens: 193_900,
					cost_components: [],
				},
			},
		}),
	);
	assert.ok(values(full).includes("100%"));
	assert.ok(full.textContent.includes("193.9k / 193.9k"));
	for (const last_usage of [
		null,
		undefined,
		{},
		receipt,
		{ cache_read_tokens: 0 },
	]) {
		assert.equal(lastCacheRead(0, { ...frontend, last_usage }), null);
	}
});

test("the last provider measurement survives a post-call compaction estimate", () => {
	const result = lastCacheRead(193_900, {
		...frontend,
		context_is_estimate: true,
		context_tokens: 12_400,
	});
	assert.equal(result.total, 199_400);
});

test("incomplete or out-of-sync receipts cannot borrow the gauge or another call", () => {
	for (const last_usage of [
		null,
		{ input_tokens: 200_000, output_tokens: 5_000 },
		{ ...receipt, cache_read_tokens: 193_901 },
		{ ...receipt, cost_components: [receipt, { cache_read_tokens: 1 }] },
		{ ...receipt, cost_components: [receipt, null] },
		{ ...receipt, cost_components: {} },
	]) {
		assert.deepEqual(
			lastCacheRead(193_900, { ...frontend, last_usage }),
			countOnly,
		);
	}
	for (const context_tokens of [
		undefined,
		null,
		0,
		-1,
		193_899,
		199_400.5,
		"199400",
		Number.NaN,
		Number.POSITIVE_INFINITY,
	]) {
		const last_usage = { ...receipt, context_tokens, input_tokens: 199_400 };
		assert.deepEqual(
			lastCacheRead(193_900, { ...frontend, last_usage }),
			countOnly,
		);
	}
	for (const read of [
		undefined,
		null,
		-1,
		0.5,
		"1",
		Number.NaN,
		Number.POSITIVE_INFINITY,
	]) {
		assert.equal(lastCacheRead(read, frontend), null);
	}
});

test("only an explicitly measured legacy gauge can back a positive routed count", () => {
	const legacy = { context_tokens: 199_400, context_is_estimate: false };
	assert.equal(lastCacheRead(193_900, legacy).fraction, 193_900 / 199_400);
	for (const context_is_estimate of [true, null, undefined]) {
		assert.deepEqual(
			lastCacheRead(193_900, { ...legacy, context_is_estimate }),
			countOnly,
		);
	}
	for (const story of [stories.Estimated, stories.FrontendUnmeasured]) {
		const cache = cacheSection(render(story.args));
		assert.ok(values(cache).includes("193.9k"));
		assert.ok(!cache.textContent.includes("Cache hit rate"));
	}
});

test("formatted pairs on an old owner are preserved but never parsed into a hit rate", () => {
	const body = render(stories.NoNumbers.args);
	assert.ok(body.textContent.includes(outcome.data.items.at(-1)[0]));
	assert.ok(body.textContent.includes("193.9k"));
	assert.equal(cacheSection(body), undefined);
});
