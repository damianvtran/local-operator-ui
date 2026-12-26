import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { TYPE, parse } from "@formatjs/icu-messageformat-parser";
import { build } from "esbuild";
import { IntlMessageFormat } from "intl-messageformat";

/*
 * Arabic ACTIVATION (ar, RTL).
 *
 * Mirrors `ur-activation.test.mjs` / `vi-activation.test.mjs`: the REAL bundled
 * catalogue is exercised through `t()`, so a forgotten generated import or an
 * un-translated namespace cannot silently leave the locale rendering English.
 *
 * NO TRANSLATION IS HARD-CODED HERE. Expectations are read from the shipped
 * `src/i18n/catalogues/ar/*.json` and compared with English (must differ)
 * and with an independent ICU render (must match), so the test stays valid
 * whatever wording the audited translation settles on. Plural arms are derived
 * from `Intl.PluralRules("ar")`, never from the catalogue under test.
 *
 * This file FAILS until `src/i18n/catalogues/ar/` is written and
 * `node scripts/i18n/generate.mjs` has registered it: until then
 * `keys.bundledCatalogues.ar` is absent.
 */
const bundle = await build({
	stdin: {
		contents: [
			'export * as messages from "./src/i18n/messages";',
			'export * as locale from "./src/i18n/locale";',
			'export * as keys from "./src/i18n/keys.gen";',
			'export * as direction from "./src/i18n/direction";',
			'export * as catalogueLocale from "./src/i18n/catalogue-locale";',
			'export * as bidi from "./src/i18n/bidi";',
		].join("\n"),
		resolveDir: new URL("../../", import.meta.url).pathname,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const { messages, locale, keys, direction, catalogueLocale, bidi } =
	await import(
		`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
	);

const TAG = "ar";
const DEVICE_TAGS = ["ar-SA", "ar-EG", "ar-AE"];
const COUNTS = [0, 1, 2, 3, 11, 100];
const CATALOGUE_DIR = new URL(
	`../../src/i18n/catalogues/${TAG}/`,
	import.meta.url,
);
const EN_DIR = new URL("../../src/i18n/catalogues/en/", import.meta.url);

/** Manual bidi controls: runtime isolation (`bidi.ts`) is the only thing that may add them. */
const MANUAL_BIDI = /[\u200E\u200F\u202A-\u202E\u2066-\u2069\u061C]/;
const BIDI_CONTROLS = /[\u200E\u200F\u202A-\u202E\u2066-\u2069\u061C]/g;
/** Urdu-only letters and the Urdu full stop: wrong script for Arabic copy. */
const URDU_ONLY = /[\u0679\u0688\u0691\u06BA\u06D2\u06BE\u06C1\u06D4]/;

const namespaceFiles = () =>
	readdirSync(CATALOGUE_DIR)
		.filter((name) => name.endsWith(".json") && !name.endsWith(".context.json"))
		.sort();
const readJson = (dir, file) =>
	JSON.parse(readFileSync(new URL(file, dir), "utf8"));

/** Real English keys whose message is a top-level `count` plural. */
const PLURAL_KEYS = [
	"ui.canvas.files.count",
	"ui.agents.teams.member_count",
	"ui.chat.approval.queue.minimized_count",
];

test("ar is a bundled catalogue and every device tag resolves to it", () => {
	assert.ok(
		keys.bundledCatalogues[TAG],
		`the generated bundle has no ${TAG} catalogue`,
	);
	assert.ok(
		Object.keys(keys.bundledCatalogues[TAG]).length > 3000,
		`the bundled ${TAG} catalogue is unexpectedly small`,
	);
	for (const tag of [TAG, ...DEVICE_TAGS]) {
		assert.equal(catalogueLocale.resolveCatalogueLocale(tag), TAG, tag);
	}
	assert.equal(direction.textDirectionFor(TAG), "rtl");
	for (const tag of DEVICE_TAGS) {
		assert.equal(direction.resolveLanguage(tag).dir, "rtl", tag);
		assert.equal(direction.resolveLanguage(tag).lang, tag, tag);
	}
});

test("shipped Arabic renders real UI keys from its own catalogue, then switches back to English", () => {
	const english = keys.bundledEnglish;
	try {
		locale.setLocale(TAG);
		for (const key of [
			"ui.settings.page.title",
			"ui.console.cleanup.label",
			"ui.common.actions.retry",
		]) {
			const rendered = messages.t(key);
			assert.equal(rendered, keys.bundledCatalogues[TAG][key], key);
			assert.notEqual(rendered, english[key], `${key} must not be English`);
			assert.notEqual(rendered, key, `${key} resolved`);
		}
		const step = messages.t("ui.onboarding.modal.step_of", {
			current: 2,
			total: 5,
		});
		assert.notEqual(step, "Step 2 of 5");
		assert.ok(step.includes("2") && step.includes("5"), step);
		assert.doesNotMatch(step, /[{}]/);
		// The ::group-off skeleton keeps the raw digits at >= 1000 in every locale.
		const big = messages.t("ui.onboarding.modal.step_of", {
			current: 1234567,
			total: 2000000,
		});
		assert.ok(big.includes("1234567") && big.includes("2000000"), big);
		assert.equal(
			messages.t("ui.console.capacity.summary_compact_bare", {
				live: 1234567,
				limit: 2000000,
			}),
			"1234567/2000000",
		);
		locale.setLocale("en");
		assert.equal(messages.t("ui.settings.page.title"), "Settings");
		assert.equal(
			messages.t("ui.console.cleanup.label"),
			english["ui.console.cleanup.label"],
		);
	} finally {
		locale.setLocale("en");
	}
});

test("every namespace ar ships is wired and carries translated copy", () => {
	const files = namespaceFiles();
	assert.ok(
		files.length >= 55,
		`${TAG} carries ${files.length} namespace files`,
	);
	try {
		locale.setLocale(TAG);
		let proved = 0;
		for (const file of files) {
			const catalogue = readJson(CATALOGUE_DIR, file);
			const source = readJson(EN_DIR, file);
			// One argument-free, actually-translated key per namespace proves the
			// bundled catalogue answered: `t()` returned the locale value, not English.
			const key = Object.entries(catalogue).find(
				([id, value]) =>
					typeof value === "string" &&
					value !== "" &&
					!value.includes("{") &&
					value !== source[id],
			)?.[0];
			if (!key) continue;
			assert.equal(
				messages.t(key).replace(BIDI_CONTROLS, ""),
				catalogue[key].replace(BIDI_CONTROLS, ""),
				`${file}: ${key}`,
			);
			proved += 1;
		}
		assert.ok(proved >= 54, `only ${proved} namespaces proved carried`);
		console.log(`${TAG} carried ${proved} namespaces`);
	} finally {
		locale.setLocale("en");
	}
});

/**
 * The text a count renders to, computed WITHOUT the product's plural selection:
 * the arm is chosen by `Intl.PluralRules(TAG)` (an exact `=n` arm first, as ICU
 * specifies), the plural element is replaced by that arm's elements, and the
 * result is formatted by a separate IntlMessageFormat.
 */
function expectedPlural(message, count) {
	const category = new Intl.PluralRules(TAG).select(count);
	let arm = "";
	const swap = (elements) =>
		elements.flatMap((element) => {
			if (element.type === TYPE.plural && element.value === "count") {
				const options = element.options;
				const chosen =
					options[`=${count}`] ?? options[category] ?? options.other;
				assert.ok(chosen, `${TAG}: no arm for ${category} and no other`);
				arm = options[`=${count}`]
					? `=${count}`
					: options[category]
						? category
						: "other";
				return swap(chosen.value).map((inner) =>
					inner.type === TYPE.pound
						? {
								type: TYPE.number,
								value: "count",
								style: null,
								location: inner.location,
							}
						: inner,
				);
			}
			return [element];
		});
	const ast = swap(parse(message));
	return {
		text: new IntlMessageFormat(ast, TAG).format({ count }),
		arm,
	};
}

test("plural arms follow Intl.PluralRules(ar) for realistic counts", () => {
	const armsSeen = new Set();
	try {
		locale.setLocale(TAG);
		for (const key of PLURAL_KEYS) {
			const message = keys.bundledCatalogues[TAG][key];
			assert.equal(typeof message, "string", `${TAG} ships ${key}`);
			assert.notEqual(
				message,
				keys.bundledEnglish[key],
				`${key} is translated`,
			);
			const rendered = new Map();
			for (const count of COUNTS) {
				const expected = expectedPlural(message, count);
				armsSeen.add(expected.arm);
				const raw = messages.translateRaw(key, { count });
				assert.equal(
					raw,
					expected.text,
					`${TAG} ${key} count=${count} (${expected.arm})`,
				);
				// The marked path differs from the raw one only by bidi controls.
				assert.equal(
					messages.t(key, { count }).replace(BIDI_CONTROLS, ""),
					raw.replace(BIDI_CONTROLS, ""),
				);
				assert.doesNotMatch(raw, /[{}#]/, `${key} count=${count}: ${raw}`);
				rendered.set(count, raw.replaceAll(String(count), "#"));
			}
			// Arabic has six cardinal categories; the digit-stripped renderings of
			// 1 / 2 / 3 / 11 must therefore be four distinct phrasings.
			const phrasing = [1, 2, 3, 11].map((n) => rendered.get(n));
			assert.equal(
				new Set(phrasing).size,
				4,
				`${key}: ${JSON.stringify(phrasing)}`,
			);
		}
		console.log(
			`${TAG} plural arms exercised: ${[...armsSeen].sort().join(", ")}`,
		);
		const categories = new Set(
			COUNTS.map((n) => new Intl.PluralRules(TAG).select(n)),
		);
		assert.ok(categories.size >= 5, [...categories].join(","));
	} finally {
		locale.setLocale("en");
	}
});

test("plural numbers follow Intl.NumberFormat(ar) where the message groups, and stay raw where it says group-off", () => {
	try {
		locale.setLocale(TAG);
		const number = new Intl.NumberFormat(TAG);
		// `#` is the locale's own number format.
		const pound = messages.translateRaw("ui.agents.teams.member_count", {
			count: 1234567,
		});
		assert.ok(pound.includes(number.format(1234567)), pound);
		// `{count, number, ::group-off}` is raw digits in every locale (#1131).
		const raw = messages.translateRaw("ui.canvas.files.count", {
			count: 1234567,
		});
		assert.ok(raw.includes("1234567"), raw);
		assert.doesNotMatch(raw.replace("1234567", ""), /\p{Nd}/u, raw);
	} finally {
		locale.setLocale("en");
	}
});

test("the bundled Arabic catalogue carries no manual bidi controls and is NFC", () => {
	const problems = [];
	let checked = 0;
	for (const file of namespaceFiles()) {
		for (const [key, value] of Object.entries(readJson(CATALOGUE_DIR, file))) {
			checked += 1;
			if (typeof value !== "string") {
				problems.push(`${key}: not a string`);
				continue;
			}
			if (MANUAL_BIDI.test(value)) problems.push(`${key}: manual bidi control`);
			if (value.normalize("NFC") !== value) problems.push(`${key}: not NFC`);
			if (URDU_ONLY.test(value)) problems.push(`${key}: Urdu-only character`);
		}
	}
	assert.ok(checked > 3000, `only ${checked} values scanned`);
	assert.deepEqual(problems, []);
	console.log(`${TAG} values scanned: ${checked}`);
});

/*
 * ARABIC IS THE SECOND RTL LOCALE, so it must take the same runtime bidi path as
 * Urdu: the catalogue stays in logical order with no controls and `translate()`
 * adds the isolates (`src/i18n/bidi.ts`). Fixtures are registered under a
 * synthetic key set (the served-catalogue seam) so they do not depend on
 * catalogue wording; the contract under test is the isolation of Latin tokens
 * inside Arabic text.
 */
test("technical tokens are isolated at runtime inside Arabic copy, and not in English", () => {
	const FSI = "\u2068";
	const LRI = "\u2066";
	const PDI = "\u2069";
	messages.registerCatalogue(TAG, {
		"fx.name":
			"\u062A\u0639\u0630\u0651\u0631 \u062A\u0634\u063A\u064A\u0644 {name}",
		"fx.sigil":
			"\u0627\u0643\u062A\u0628 /stop \u0644\u0644\u0625\u064A\u0642\u0627\u0641",
		"fx.size": "\u0627\u0644\u062D\u062F {size}",
	});
	try {
		assert.equal(
			messages.translate("fx.name", { name: "model.ts" }, TAG),
			`\u062A\u0639\u0630\u0651\u0631 \u062A\u0634\u063A\u064A\u0644 ${FSI}model.ts${PDI}`,
		);
		assert.equal(
			messages.translateRaw("fx.name", { name: "model.ts" }, TAG),
			"\u062A\u0639\u0630\u0651\u0631 \u062A\u0634\u063A\u064A\u0644 model.ts",
			"negative control: the raw path carries no controls",
		);
		assert.equal(
			messages.translate("fx.sigil", {}, TAG),
			`\u0627\u0643\u062A\u0628 ${LRI}/stop${PDI} \u0644\u0644\u0625\u064A\u0642\u0627\u0641`,
		);
		assert.equal(
			bidi.isolateArguments({ name: "/model" }, new Set(["name"])).name,
			`${FSI}/model${PDI}`,
		);
		// A bare number is neutral-safe and stays unwrapped.
		assert.equal(
			messages.translate("fx.size", { size: "10" }, TAG),
			"\u0627\u0644\u062D\u062F 10",
		);
	} finally {
		messages.clearRegisteredCatalogues();
	}
});

test("Arabic direction: ar and its regions are RTL, the manifest alone decides", () => {
	for (const tag of ["ar", "ar-SA", "ar-EG", "ar-AE"]) {
		assert.equal(direction.textDirectionFor(tag), "rtl", tag);
	}
	assert.equal(direction.textDirectionFor("ko"), "ltr");
	assert.equal(direction.textDirectionFor("pt-BR"), "ltr");
});
