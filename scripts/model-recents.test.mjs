import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build, stop } from "esbuild";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * The model picker's Recents memory: frecency decay, ranking, persisted
 * sanitising, the preferences store's write path, and the promotion rule that
 * floats recently used models to the top of `modelPickerOptions`.
 *
 * The pure module is bundled with the store so the hydration proof runs zustand's
 * own persistence over a seeded blob that predates `modelRecents`. The promotion
 * rule is bundled from `destination-pickers.tsx` itself; a source pin covers the
 * `ModelPicker` call site, which cannot be mounted cheaply here.
 */

const memory = new Map();
globalThis.localStorage = {
	getItem: (key) => (memory.has(key) ? memory.get(key) : null),
	setItem: (key, value) => void memory.set(key, String(value)),
	removeItem: (key) => void memory.delete(key),
	clear: () => memory.clear(),
	key: (index) => [...memory.keys()][index] ?? null,
	get length() {
		return memory.size;
	},
};

/*
 * A blob written by a build before `modelRecents` existed, at the version the
 * store ships today: no key, so the store's custom merge (which spreads the
 * current state first) must leave the initial `[]` in place with no migration
 * step of its own.
 */
memory.set(
	"ui-preferences-storage",
	JSON.stringify({
		state: { profileRecents: { agent: ["coder"], team: [] } },
		version: 8,
	}),
);

/*
 * ORDER MATTERS FOR MEMORY. Both graphs are ~18 MB of local modules, and
 * esbuild's service stays alive until `stop()`, so the picker bundle is built
 * and evaluated first (stopping esbuild before evaluating it) and the store
 * bundle follows; overlapping both peaks exceeds the 1 GB test-command budget.
 *
 * `destination-pickers.tsx` is bundled through CommonJS with installed packages
 * external (the recipe `draft-selection.test.mjs` uses for the same module):
 * MUI's directory-specifier ESM files do not resolve as native ESM under Node.
 */
let pickersBundle = await build({
	stdin: {
		contents: `
			export { modelPickerOptions } from "./src/renderer/src/features/chat/pickers/destination-pickers";
		`,
		resolveDir: ROOT,
	},
	bundle: true,
	packages: "external",
	format: "cjs",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": join(ROOT, "src/renderer/src/shared"),
		"@features": join(ROOT, "src/renderer/src/features"),
		"@renderer": join(ROOT, "src/renderer/src"),
	},
	loader: { ".css": "empty" },
	jsx: "automatic",
	write: false,
	logLevel: "silent",
});

const pickersModule = { exports: {} };
const pickersText = pickersBundle.outputFiles[0].text;
pickersBundle.outputFiles.length = 0;
pickersBundle = null;
await stop();
new Function("require", "module", "exports", pickersText)(
	createRequire(import.meta.url),
	pickersModule,
	pickersModule.exports,
);
const { modelPickerOptions } = pickersModule.exports;

const storeBundle = await build({
	stdin: {
		contents: [
			'export { MODEL_RECENTS_SHOWN, MODEL_RECENTS_STORED, MODEL_RECENTS_HALF_LIFE_MS, modelRecentScore, recordModelUse, rankRecentModels, parseModelRecents } from "./src/renderer/src/features/chat/pickers/model-recents";',
			'export { UI_PREFERENCES_VERSION, useUiPreferencesStore as store, persistedUiPreferences } from "./src/renderer/src/shared/store/ui-preferences-store";',
		].join("\n"),
		resolveDir: ROOT,
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@shared": join(ROOT, "src/renderer/src/shared"),
		"@features": join(ROOT, "src/renderer/src/features"),
	},
	logLevel: "silent",
});
const storeText = storeBundle.outputFiles[0].text;
storeBundle.outputFiles.length = 0;
await stop();
const {
	MODEL_RECENTS_SHOWN,
	MODEL_RECENTS_STORED,
	MODEL_RECENTS_HALF_LIFE_MS,
	modelRecentScore,
	recordModelUse,
	rankRecentModels,
	parseModelRecents,
	UI_PREFERENCES_VERSION,
	store,
	persistedUiPreferences,
} = await import(
	`data:text/javascript;base64,${Buffer.from(storeText).toString("base64")}`
);

const DAY = 24 * 60 * 60 * 1000;
const DAY_MS = DAY;
const HALF_LIFE = 14 * DAY_MS;
const NOW = 1_700_000_000_000;

test("the constants describe a 14-day half-life and bounded rings", () => {
	assert.equal(MODEL_RECENTS_SHOWN, 5);
	assert.equal(MODEL_RECENTS_STORED, 24);
	assert.equal(MODEL_RECENTS_HALF_LIFE_MS, HALF_LIFE);
});

test("modelRecentScore decays by half every 14 days and count scales weight", () => {
	const entry = { selector: "a/b", count: 4, lastUsedAt: NOW };
	assert.equal(modelRecentScore(entry, NOW), 4);
	assert.equal(modelRecentScore(entry, NOW + HALF_LIFE), 2);
	assert.equal(
		modelRecentScore(entry, NOW + 2 * HALF_LIFE),
		1,
		"two half-lives lose three quarters of the weight",
	);
	// A clock that moved backwards must not inflate the weight.
	assert.equal(modelRecentScore(entry, NOW - DAY_MS), 4);
});

test("recordModelUse increments an existing selector, dedupes, and orders by score", () => {
	const entries = [
		{ selector: "a/old", count: 1, lastUsedAt: NOW - 3 * HALF_LIFE },
		{ selector: "b/recent", count: 1, lastUsedAt: NOW - HALF_LIFE },
	];
	const next = recordModelUse(entries, "c/fresh", NOW);
	assert.deepEqual(
		next.map((entry) => entry.selector),
		["c/fresh", "b/recent", "a/old"],
	);

	const again = recordModelUse(next, "a/old", NOW);
	assert.equal(
		again.length,
		3,
		"an existing selector is updated, never duplicated",
	);
	assert.deepEqual(
		again.find((entry) => entry.selector === "a/old"),
		{ selector: "a/old", count: 2, lastUsedAt: NOW },
	);
	assert.equal(again[0].selector, "a/old", "newest use moves it to the front");
	assert.deepEqual(
		entries,
		[
			{ selector: "a/old", count: 1, lastUsedAt: NOW - 3 * HALF_LIFE },
			{ selector: "b/recent", count: 1, lastUsedAt: NOW - HALF_LIFE },
		],
		"the input array is not mutated",
	);
});

test("recordModelUse sorts ties by lastUsedAt then selector", () => {
	const entries = [
		{ selector: "b/model", count: 1, lastUsedAt: NOW },
		{ selector: "a/model", count: 1, lastUsedAt: NOW },
	];
	const inserted = recordModelUse(entries, "c/model", NOW);
	assert.deepEqual(
		inserted.map((entry) => entry.selector),
		["a/model", "b/model", "c/model"],
	);
	const fresher = recordModelUse(
		[
			{ selector: "same/count", count: 2, lastUsedAt: NOW - HALF_LIFE },
			{ selector: "newer", count: 1, lastUsedAt: NOW },
		],
		"fresh",
		NOW,
	);
	assert.equal(fresher[0].selector, "fresh");
	assert.equal(
		fresher[1].selector,
		"newer",
		"equal scores prefer the newer use",
	);
});

test("recordModelUse trims the ring to MODEL_RECENTS_STORED, dropping the weakest", () => {
	const full = Array.from({ length: MODEL_RECENTS_STORED }, (_, index) => ({
		selector: `m/${index}`,
		count: 1,
		lastUsedAt: NOW - (MODEL_RECENTS_STORED - index) * HALF_LIFE,
	}));
	const next = recordModelUse(full, "fresh/one", NOW);
	assert.equal(next.length, MODEL_RECENTS_STORED);
	assert.equal(next[0].selector, "fresh/one");
	assert.equal(
		next.some((entry) => entry.selector === "m/0"),
		false,
	);
	assert.equal(
		next.some((entry) => entry.selector === "m/1"),
		true,
	);
});

test("rankRecentModels orders by frecency, caps at the limit, and breaks ties", () => {
	const entries = [
		{ selector: "a/rare-old", count: 10, lastUsedAt: NOW - 3 * HALF_LIFE - 1 },
		{ selector: "b/often-now", count: 2, lastUsedAt: NOW },
		{ selector: "c/never-again", count: 1, lastUsedAt: NOW - HALF_LIFE },
	];
	// a/rare-old ≈ 1.25, b/often-now = 2, c/never-again = 0.5.
	assert.deepEqual(rankRecentModels(entries, NOW), [
		"b/often-now",
		"a/rare-old",
		"c/never-again",
	]);
	assert.deepEqual(rankRecentModels(entries, NOW, 2), [
		"b/often-now",
		"a/rare-old",
	]);
	assert.deepEqual(rankRecentModels(entries, NOW, 0), []);
	assert.deepEqual(
		rankRecentModels(
			[
				{ selector: "z/model", count: 1, lastUsedAt: NOW },
				{ selector: "y/model", count: 1, lastUsedAt: NOW },
			],
			NOW,
		),
		["y/model", "z/model"],
	);
	const many = Array.from({ length: MODEL_RECENTS_SHOWN + 3 }, (_, index) => ({
		selector: `m/${index}`,
		count: index + 1,
		lastUsedAt: NOW,
	}));
	assert.equal(rankRecentModels(many, NOW).length, MODEL_RECENTS_SHOWN);
});

test("parseModelRecents rejects garbage and sanitises untrusted entries", () => {
	assert.deepEqual(parseModelRecents(null), []);
	assert.deepEqual(parseModelRecents(undefined), []);
	assert.deepEqual(parseModelRecents("garbage"), []);
	assert.deepEqual(parseModelRecents({ selector: "a/b", count: 1 }), []);
	assert.deepEqual(
		parseModelRecents([
			null,
			"a/b",
			{},
			{ selector: "", count: 1, lastUsedAt: 1 },
			{ selector: "   ", count: 1, lastUsedAt: 1 },
			{ selector: "a/zero-count", count: 0, lastUsedAt: 1 },
			{ selector: "a/negative-count", count: -2, lastUsedAt: 1 },
			{ selector: "a/nan-count", count: Number.NaN, lastUsedAt: 1 },
			{
				selector: "a/inf-count",
				count: Number.POSITIVE_INFINITY,
				lastUsedAt: 1,
			},
			{ selector: "a/zero-time", count: 1, lastUsedAt: 0 },
			{ selector: "a/negative-time", count: 1, lastUsedAt: -5 },
			{ selector: "a/string-time", count: 1, lastUsedAt: "100" },
			{ selector: "a/valid", count: 2, lastUsedAt: NOW },
		]),
		[{ selector: "a/valid", count: 2, lastUsedAt: NOW }],
	);
});

test("parseModelRecents dedupes by selector, keeping the stronger entry", () => {
	const parsed = parseModelRecents([
		{ selector: "a/dup", count: 1, lastUsedAt: NOW },
		{ selector: "a/dup", count: 3, lastUsedAt: NOW - DAY_MS },
		{ selector: "b/dup", count: 2, lastUsedAt: NOW - DAY_MS },
		{ selector: "b/dup", count: 2, lastUsedAt: NOW },
	]);
	assert.deepEqual(parsed, [
		{ selector: "a/dup", count: 3, lastUsedAt: NOW - DAY_MS },
		{ selector: "b/dup", count: 2, lastUsedAt: NOW },
	]);
});

test("parseModelRecents caps the ring at MODEL_RECENTS_STORED", () => {
	const raw = Array.from({ length: MODEL_RECENTS_STORED + 5 }, (_, index) => ({
		selector: `m/${index}`,
		count: 1,
		lastUsedAt: NOW - index,
	}));
	const parsed = parseModelRecents(raw);
	assert.equal(parsed.length, MODEL_RECENTS_STORED);
	assert.equal(parsed[0].selector, "m/0");
});

test("parseModelRecents keeps the strongest entries when an oversized blob is capped", () => {
	const weak = Array.from({ length: MODEL_RECENTS_STORED }, (_, index) => ({
		selector: `weak/${index}`,
		count: 1,
		lastUsedAt: NOW - index * 1000,
	}));
	const strong = [
		{ selector: "strong/most", count: 9, lastUsedAt: NOW - DAY_MS },
		{ selector: "strong/recent", count: 2, lastUsedAt: NOW },
	];
	// Strongest entries sit LAST in the corrupted array, and the oldest of the
	// weak tail would have been kept by an order-only slice.
	const parsed = parseModelRecents([...weak, ...strong]);
	assert.equal(parsed.length, MODEL_RECENTS_STORED);
	assert.equal(parsed[0].selector, "strong/most");
	assert.equal(parsed[1].selector, "strong/recent");
	assert.equal(
		parsed.some((entry) => entry.selector === "weak/23"),
		false,
		"the oldest weak entries are the ones dropped",
	);
	assert.equal(
		parsed.some((entry) => entry.selector === "weak/0"),
		true,
		"the newest weak entries still fill the remaining slots",
	);
});

test("a corrupted persisted modelRecents hydrates to a sanitised [] through the merge", async () => {
	const before = memory.get("ui-preferences-storage");
	const persisted = persistedUiPreferences(store.getState());
	memory.set(
		"ui-preferences-storage",
		JSON.stringify({
			state: { ...persisted, modelRecents: "garbage" },
			version: UI_PREFERENCES_VERSION,
		}),
	);
	await store.persist.rehydrate();
	assert.deepEqual(store.getState().modelRecents, []);
	memory.set("ui-preferences-storage", before);
	await store.persist.rehydrate();
});

test("a persisted blob without modelRecents hydrates to [] with no migration step", () => {
	// Read before any test writes: the state a real upgrade boots in.
	assert.deepEqual(store.getState().modelRecents, []);
	assert.deepEqual(store.getState().profileRecents.agent, ["coder"]);
});

test("rememberModel records through the store, persists, and heals malformed state", () => {
	store.getState().rememberModel("anthropic/claude-opus-5");
	let recents = store.getState().modelRecents;
	assert.equal(recents.length, 1);
	assert.equal(recents[0].selector, "anthropic/claude-opus-5");
	assert.equal(recents[0].count, 1);
	assert.ok(recents[0].lastUsedAt > 0);

	store.getState().rememberModel("anthropic/claude-opus-5");
	recents = store.getState().modelRecents;
	assert.equal(recents.length, 1, "a repeat increments instead of duplicating");
	assert.equal(recents[0].count, 2);

	store.getState().rememberModel("openai/gpt-6-luna");
	recents = store.getState().modelRecents;
	assert.equal(recents.length, 2);
	assert.equal(
		recents[0].selector,
		"anthropic/claude-opus-5",
		"frequency keeps the twice-used model ahead of the once-used one",
	);

	const written = JSON.parse(memory.get("ui-preferences-storage"));
	assert.deepEqual(written.state.modelRecents, recents);
	assert.equal(written.version, UI_PREFERENCES_VERSION);

	// A corrupted array value from storage is sanitised before the write, so the
	// action cannot throw on `.find`/`.filter` and leaves a clean ring.
	store.setState({ modelRecents: "not-an-array" });
	store.getState().rememberModel("fresh/model");
	recents = store.getState().modelRecents;
	assert.deepEqual(
		recents.map((entry) => entry.selector),
		["fresh/model"],
	);
});

test("persistedUiPreferences keeps modelRecents", () => {
	const persisted = persistedUiPreferences({
		modelRecents: [{ selector: "a/b", count: 2, lastUsedAt: NOW }],
		runPanelReveal: { section: "todos" },
	});
	assert.deepEqual(persisted.modelRecents, [
		{ selector: "a/b", count: 2, lastUsedAt: NOW },
	]);
});

const row = (overrides) => ({
	provider: "anthropic",
	model_id: "model",
	selector: "anthropic/model",
	label: "Model",
	connected: true,
	context_window: 200_000,
	input_price: -1,
	output_price: -1,
	...overrides,
});

const ROWS = [
	row({
		selector: "anthropic/claude-opus-5",
		label: "Claude Opus 5",
		input_price: 15,
		output_price: 75,
	}),
	row({
		selector: "openai/gpt-6-luna",
		label: "GPT-6 Luna",
		// The selector's own provider: a section heading now reads `row.provider`.
		provider: "openai",
		model_id: "gpt-6-luna",
	}),
	row({
		selector: "zai/glm-5",
		label: "GLM-5",
		provider: "zai",
		model_id: "glm-5",
		connected: false,
	}),
	row({ selector: "anthropic/claude-sonnet-5", label: "Claude Sonnet 5" }),
];

test("modelPickerOptions groups rows by provider in first-seen order without recents", () => {
	const plain = modelPickerOptions(ROWS, { credentialsKnown: true });
	assert.deepEqual(
		plain.map((option) => [option.value, option.group]),
		[
			// First-seen provider order (`anthropic` leads `rows`), each provider's
			// switchable rows in input order before its connect rows.
			["anthropic/claude-opus-5", "anthropic"],
			["anthropic/claude-sonnet-5", "anthropic"],
			["openai/gpt-6-luna", "openai"],
			["zai/glm-5", "zai"],
		],
	);
	assert.deepEqual(
		plain.map((option) => option.routeLabel),
		plain.map((option) => option.group),
		"every row names its provider route for the flat search list",
	);
	assert.deepEqual(
		plain.map((option) => option.ariaContext),
		plain.map((option) => option.group),
		"every row carries its provider as aria-description context",
	);
	// Provider sections carry no provider slug, `aggregated` word or sign-in
	// caveat on connected rows: only the sign-in caveat and the price pair.
	const opus = plain.find(
		(option) => option.value === "anthropic/claude-opus-5",
	);
	assert.equal(opus?.label, "Claude Opus 5");
	assert.equal(opus?.description, "$15/75");
	assert.equal(
		opus?.meta,
		"200k",
		"context window uses the inline-list formatter",
	);
	const glm = plain.find((option) => option.value === "zai/glm-5");
	assert.equal(glm?.description, "needs sign-in");
	assert.equal(glm?.action?.kind, "connect");
	assert.equal(glm?.groupKind, undefined);
	assert.deepEqual(
		modelPickerOptions(ROWS, {
			credentialsKnown: true,
			recentSelectors: [],
		}),
		plain,
	);
});

test("modelPickerOptions promotes recent rows to a Recents group with no duplicates", () => {
	const options = modelPickerOptions(ROWS, {
		credentialsKnown: true,
		recentSelectors: [
			"anthropic/claude-sonnet-5",
			"openai/gpt-6-luna",
			"anthropic/missing",
			"anthropic/claude-sonnet-5",
		],
	});
	assert.deepEqual(
		options.map((option) => [option.value, option.group]),
		[
			["anthropic/claude-sonnet-5", "Recents"],
			["openai/gpt-6-luna", "Recents"],
			// Provider sections keep first-seen order; promoted rows leave their
			// section rather than repeating in it.
			["anthropic/claude-opus-5", "anthropic"],
			["zai/glm-5", "zai"],
		],
	);
	assert.deepEqual(
		options.slice(0, 2).map((option) => option.groupKind),
		["recents", "recents"],
	);
	assert.deepEqual(
		options.slice(2).map((option) => option.groupKind),
		[undefined, undefined],
	);
	assert.equal(
		new Set(options.map((option) => option.value)).size,
		options.length,
		"a promoted value appears exactly once",
	);
	assert.equal(
		options.filter((option) => option.groupKind === "recents").length,
		2,
	);
});

test("modelPickerOptions does not promote a needs-sign-in connect row", () => {
	const options = modelPickerOptions(ROWS, {
		credentialsKnown: true,
		recentSelectors: ["zai/glm-5", "anthropic/claude-opus-5"],
	});
	assert.deepEqual(
		options.map((option) => [option.value, option.group]),
		[
			["anthropic/claude-opus-5", "Recents"],
			["anthropic/claude-sonnet-5", "anthropic"],
			["openai/gpt-6-luna", "openai"],
			["zai/glm-5", "zai"],
		],
	);
	const glm = options.find((option) => option.value === "zai/glm-5");
	assert.equal(glm?.action?.kind, "connect");
	assert.equal(
		glm?.group,
		"zai",
		"needs-sign-in rows stay under their provider",
	);
});

test("needs-sign-in and stale selectors do not consume a Recents slot", () => {
	const rows = [
		row({ selector: "a/one", model_id: "one", label: "One" }),
		row({ selector: "b/two", model_id: "two", label: "Two", provider: "b" }),
		row({
			selector: "c/three",
			model_id: "three",
			label: "Three",
			provider: "c",
		}),
		row({ selector: "d/four", model_id: "four", label: "Four", provider: "d" }),
		row({ selector: "e/five", model_id: "five", label: "Five", provider: "e" }),
		row({ selector: "f/six", model_id: "six", label: "Six", provider: "f" }),
		row({
			selector: "zai/glm-5",
			model_id: "glm-5",
			label: "GLM-5",
			provider: "zai",
			connected: false,
		}),
	];
	const options = modelPickerOptions(rows, {
		credentialsKnown: true,
		recentSelectors: [
			"zai/glm-5",
			"retired/model",
			"a/one",
			"b/two",
			"c/three",
			"d/four",
			"e/five",
			"f/six",
		],
	});
	const recents = options.filter((option) => option.group === "Recents");
	assert.deepEqual(
		recents.map((option) => option.value),
		["a/one", "b/two", "c/three", "d/four", "e/five"],
		"five eligible rows are promoted in order despite two ineligible ones first",
	);
	assert.equal(recents.length, MODEL_RECENTS_SHOWN);
	assert.equal(
		options.find((option) => option.value === "zai/glm-5")?.group,
		"zai",
		"a connect row stays in its provider section, not Recents",
	);
});

test("promoted options preserve current, description and meta from their row", () => {
	const rows = [
		row({
			selector: "anthropic/claude-opus-5",
			model_id: "claude-opus-5",
			label: "Claude Opus 5",
			context_window: 200_000,
			input_price: 15,
			output_price: 75,
		}),
		row({
			selector: "openai/gpt-6-luna",
			model_id: "gpt-6-luna",
			label: "GPT-6 Luna",
			provider: "openai",
			context_window: 400_000,
			input_price: 1.25,
			output_price: 10,
		}),
	];
	const plain = modelPickerOptions(rows, {
		credentialsKnown: true,
		shownSelector: "anthropic/claude-opus-5",
	});
	const promoted = modelPickerOptions(rows, {
		credentialsKnown: true,
		shownSelector: "anthropic/claude-opus-5",
		recentSelectors: ["openai/gpt-6-luna", "anthropic/claude-opus-5"],
	});
	const base = new Map(plain.map((option) => [option.value, option]));
	const recents = promoted.filter((option) => option.group === "Recents");
	assert.deepEqual(
		recents.map((option) => option.value),
		["openai/gpt-6-luna", "anthropic/claude-opus-5"],
	);
	for (const option of recents) {
		const original = base.get(option.value);
		assert.ok(original, `${option.value} has an unpromoted original`);
		assert.equal(option.label, original.label);
		assert.equal(option.meta, original.meta);
		assert.equal(option.current, original.current);
		// A promoted row leads with its provider route, then the section line.
		assert.equal(
			option.description,
			[option.routeLabel, original.description].filter(Boolean).join(" · "),
		);
		assert.equal(option.groupKind, "recents");
	}
	const currentRecent = recents.find(
		(option) => option.value === "anthropic/claude-opus-5",
	);
	assert.equal(currentRecent?.current, true, "current survives promotion");
	assert.ok(currentRecent?.meta, "meta still carries the context window");
	assert.equal(currentRecent?.meta, "200k");
	assert.ok(
		currentRecent?.description.startsWith("anthropic · "),
		"the promoted description leads with the provider route",
	);
	assert.ok(
		currentRecent?.description.includes("15"),
		"description still carries the price pair",
	);
});

const PICKERS_SOURCE = readFileSync(
	join(ROOT, "src/renderer/src/features/chat/pickers/destination-pickers.tsx"),
	"utf8",
);

test("ModelPicker passes ranked recentSelectors into modelPickerOptions", () => {
	assert.match(
		PICKERS_SOURCE,
		/const modelRecents = useUiPreferencesStore\(\(state\) => state\.modelRecents\);/,
	);
	assert.match(
		PICKERS_SOURCE,
		/const recentSelectors = useMemo\(\s*\(\) =>\s*rankRecentModels\(\s*parseModelRecents\(modelRecents\),\s*Date\.now\(\),\s*MODEL_RECENTS_STORED,\s*\),\s*\[modelRecents\],\s*\);/,
	);
	assert.match(
		PICKERS_SOURCE,
		/return modelPickerOptions\(scoped\.rows as CatalogueRow\[\], \{\s*credentialsKnown: known,\s*shownSelector,\s*recentSelectors,\s*providerLabel,\s*\}\);/,
	);
	assert.match(
		PICKERS_SOURCE,
		/\}, \[\s*catalogueDocument,\s*scoped,\s*shownSelector,\s*recentSelectors,\s*providerLabel,\s*locale,\s*\]\);/,
	);
});

test("ModelPicker records a model use only on an accepted switch", () => {
	const start = PICKERS_SOURCE.indexOf("const onPick = useCallback(");
	const end = PICKERS_SOURCE.indexOf("const persistLabel", start);
	assert.ok(start > 0 && end > start, "onPick body found");
	const onPick = PICKERS_SOURCE.slice(start, end);
	const draftSuccess = onPick.indexOf("if (receipt) {");
	const sessionSuccess = onPick.indexOf("setPickedCurrent(value);");
	assert.ok(draftSuccess > 0, "draft success branch found");
	assert.ok(sessionSuccess > draftSuccess, "session success branch found");
	assert.equal(
		(onPick.match(/rememberModel\(value\)/g) ?? []).length,
		2,
		"exactly the two success branches record a use",
	);
	assert.equal(
		onPick.slice(0, draftSuccess).includes("rememberModel"),
		false,
		"the needs-sign-in connect path and draft refusal record nothing",
	);
	assert.ok(
		onPick.slice(draftSuccess, sessionSuccess).includes("rememberModel(value)"),
		"the draft success branch records after the backend accepted the pick",
	);
	assert.ok(
		onPick.slice(sessionSuccess).startsWith("setPickedCurrent(value);") &&
			onPick.slice(sessionSuccess).includes("rememberModel(value)"),
		"the session success branch records right after the switch landed",
	);
	const unconfirmed = onPick.indexOf("setPickedCurrent(selector);");
	assert.ok(unconfirmed > 0);
	assert.equal(
		onPick.slice(unconfirmed, unconfirmed + 400).includes("rememberModel"),
		false,
		"an unconfirmed failure path never counts as a use",
	);
});
