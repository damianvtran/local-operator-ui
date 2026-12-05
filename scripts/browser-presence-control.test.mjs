import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

/**
 * The two places the agent presence feature turns state into WORDS, host-free:
 *
 *  - the address row's control (`model/presence-control.ts`): which status
 *    string a host state shows, and at which row width the control folds;
 *  - main's label resolver (`presence/labels.ts`): the overlay's labels, resolved
 *    through the catalogue in the active locale and handed to the page as data.
 *
 * Both read `ui.browser.presence`, so this is also where every label the state
 * machine can ask for is checked to EXIST in every shipped locale - a label key
 * with no catalogue entry would render its own key name over somebody's page.
 */
const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/renderer/src/features/browser/model/presence-control";',
			'export { presenceTexts } from "./src/main/browser/presence/labels";',
			'export { presentationFor, TabPresence } from "./src/main/browser/presence/state";',
			'export { ACTUATING_METHODS } from "./src/main/browser/presence/arbiter";',
			'export { setLocale, bundledCatalogues } from "./src/i18n";',
		].join("\n"),
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	write: false,
	platform: "node",
	format: "esm",
	logLevel: "silent",
	tsconfig: "tsconfig.app.json",
});
const {
	presenceStatusKey,
	presenceFold,
	PRESENCE_STATUS_KEYS,
	PRESENCE_FOLD_FULL_PX,
	PRESENCE_FOLD_BUTTON_PX,
	PRESENCE_FOLD_ICON_PX,
	presenceTexts,
	presentationFor,
	TabPresence,
	setLocale,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const catalogue = (locale) =>
	JSON.parse(
		readFileSync(
			`src/i18n/catalogues/${locale}/ui.browser.presence.json`,
			"utf8",
		),
	);
const LOCALES = JSON.parse(readFileSync("i18n/languages.json", "utf8"))
	.languages.filter((language) => language.status === "supported")
	.map((language) => language.code);

test("the control says who has the tab, and idle is a state worth saying", () => {
	const key = (activity, control) => presenceStatusKey({ activity, control });
	assert.equal(key("acting", "agent"), "ui.browser.presence.bar.agent_working");
	assert.equal(
		key("thinking", "agent"),
		"ui.browser.presence.bar.agent_working",
	);
	assert.equal(
		key("waiting", "agent"),
		"ui.browser.presence.bar.agent_waiting",
	);
	assert.equal(key("idle", "agent"), "ui.browser.presence.bar.agent_idle");
	// The person's control outranks whatever the agent was last doing.
	for (const activity of ["acting", "waiting", "thinking", "idle"])
		assert.equal(
			key(activity, "user"),
			"ui.browser.presence.bar.you_have_control",
		);
	// Every string the control can show is one the stacked cell reserves room
	// for: a status missing from this list would reflow the address field.
	for (const activity of ["acting", "waiting", "thinking", "idle"])
		for (const control of ["agent", "user"])
			assert.ok(PRESENCE_STATUS_KEYS.includes(key(activity, control)));
});

test("the control folds at 932 / 544 / 300 px, and an unmeasured row is not folded", () => {
	assert.deepEqual(
		[PRESENCE_FOLD_FULL_PX, PRESENCE_FOLD_BUTTON_PX, PRESENCE_FOLD_ICON_PX],
		[932, 544, 300],
	);
	assert.equal(presenceFold(0), "full", "not measured yet");
	assert.equal(presenceFold(1200), "full");
	assert.equal(presenceFold(1020), "full", "the default 1280 px window");
	assert.equal(presenceFold(932), "full");
	assert.equal(presenceFold(931), "button");
	assert.equal(presenceFold(544), "button");
	assert.equal(presenceFold(543), "icon");
	assert.equal(presenceFold(300), "icon");
	assert.equal(presenceFold(299), "menu");
});

test("the thresholds leave the address field its room in the longest shipped locale", () => {
	// Design review round 1, D3, measured in the built app: 212 px of fixed
	// chrome in the row; the whole control is at most 396.6 px (ru) and the
	// labelled button at most 170.8 px (vi). The first thresholds (720 / 420)
	// left the field 176.7 px and 89.7 px in ENGLISH.
	const CHROME_PX = 212;
	const FULL_CONTROL_MAX_PX = 396.6;
	const BUTTON_MAX_PX = 170.8;
	assert.ok(
		PRESENCE_FOLD_FULL_PX - CHROME_PX - FULL_CONTROL_MAX_PX >= 320,
		"320 px of address field whenever the status words show",
	);
	assert.ok(
		PRESENCE_FOLD_BUTTON_PX - CHROME_PX - BUTTON_MAX_PX >= 160,
		"160 px of address field whenever the labelled button shows",
	);
});

test("every label the overlay can ask for exists in every shipped locale, placeholders intact", () => {
	const english = catalogue("en");
	// Every method with a presentation, in each shape that changes its label.
	const asked = new Set(["thinking", "waiting"]);
	const shapes = [
		["goto", { url: "https://example.com/a" }],
		["goto", { url: "" }],
		["press", { key: "Shift+Tab" }],
		["press", {}],
		["scroll", { direction: "up" }],
		["scroll", { direction: "down" }],
		["scroll", { direction: "left" }],
		["scroll", { direction: "right" }],
		...[
			"click",
			"hover",
			"type",
			"select",
			"setvalue",
			"upload",
			"download",
			"read",
			"snapshot",
			"query",
			"screenshot",
		].map((method) => [method, {}]),
	];
	for (const [method, params] of shapes) {
		const presentation = presentationFor(method, params);
		if (presentation) asked.add(presentation.label.key);
	}
	assert.ok(asked.size >= 16, `only ${asked.size} labels were exercised`);
	const placeholders = (text) => (text.match(/\{\w+\}/g) ?? []).sort();
	for (const name of asked)
		assert.ok(
			`ui.browser.presence.${name}` in english,
			`no catalogue entry for the label "${name}"`,
		);
	assert.equal(Object.keys(english).length, 28);
	for (const locale of LOCALES) {
		const target = catalogue(locale);
		assert.deepEqual(
			Object.keys(target),
			Object.keys(english),
			`${locale} carries the same keys in the same order`,
		);
		for (const [key, text] of Object.entries(english))
			assert.deepEqual(
				placeholders(target[key]),
				placeholders(text),
				`${locale} ${key} keeps its placeholders`,
			);
	}
});

test("main resolves the overlay's labels in the active locale and hands the page templates, not sentences", () => {
	const model = new TabPresence(0);
	model.begin("press", "", { key: "Shift+Tab" }, 0);
	try {
		setLocale("en");
		const english = presenceTexts(model.snapshot());
		assert.equal(english.locale, "en");
		assert.equal(english.label, "Pressing Tab", "the last key of the chord");
		assert.equal(english.thinking, "Thinking\u2026");
		// The page fills the two values itself, so the model's words and the
		// ticking duration never pass through a format string.
		assert.deepEqual(english.intentElapsed, [
			{ v: "intent" },
			{ t: " \u00b7 " },
			{ v: "duration" },
		]);
		assert.deepEqual(english.workingElapsed, [
			{ t: "Working \u00b7 " },
			{ v: "duration" },
		]);
		setLocale("fr");
		const french = presenceTexts(model.snapshot());
		assert.equal(french.locale, "fr");
		assert.equal(
			french.label,
			catalogue("fr")["ui.browser.presence.pressing_key"].replace(
				"{key}",
				"Tab",
			),
		);
		assert.notEqual(french.thinking, english.thinking);
		// No bidi isolate travels into the page: the label is data there, and the
		// overlay sets its own direction.
		setLocale("ur");
		const urdu = presenceTexts(model.snapshot());
		assert.equal(/[\u2066-\u2069\u200e\u200f]/.test(urdu.label), false);
		assert.ok(urdu.label.includes("Tab"));
	} finally {
		setLocale("en");
	}
	// The label's identity follows the intent when there is one, so a new
	// sentence swaps the pill and an elapsed tick does not.
	const withIntent = new TabPresence(0);
	withIntent.begin("click", "Open billing", {}, 0);
	assert.equal(
		presenceTexts(withIntent.snapshot()).labelId,
		"intent:Open billing",
	);
	assert.equal(presenceTexts(model.snapshot()).labelId, "pressing_key");
});
