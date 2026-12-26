import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";

/**
 * Display-only native-script default name (`ar`/`ko`/`uk`) — operator decision
 * 2026-12-25. Runs in Node over the REAL `localizeAidaDefaultName`, the REAL
 * `resolveSeatName`, the REAL `t()` runtime and the bundled catalogues (this
 * repository's test runner is `node --test` over esbuild bundles; vitest is
 * not a dependency of this repo).
 */

const bundle = await build({
	stdin: {
		contents: [
			'export { localizeAidaDefaultName, LOCALIZED_AIDA_DEFAULT_NAMES } from "./src/renderer/src/shared/i18n/aida-name";',
			'export { resolveSeatName, MINI_COPY } from "./src/renderer/src/mini-view/mini-copy";',
			'export { t, setLocale, currentLocale } from "./src/i18n";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const m = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const {
	localizeAidaDefaultName,
	LOCALIZED_AIDA_DEFAULT_NAMES,
	resolveSeatName,
	MINI_COPY,
	t,
	setLocale,
} = m;

after(() => {
	setLocale("en");
});

test("native-script codepoints are the exact precomposed forms", () => {
	assert.deepEqual(
		[...LOCALIZED_AIDA_DEFAULT_NAMES.ar].map((c) => c.codePointAt(0)),
		[0x0622, 0x064a, 0x62f, 0x627],
	);
	assert.deepEqual(
		[...LOCALIZED_AIDA_DEFAULT_NAMES.ko].map((c) => c.codePointAt(0)),
		[0xc544, 0xc774, 0xb2e4],
	);
	assert.deepEqual(
		[...LOCALIZED_AIDA_DEFAULT_NAMES.uk].map((c) => c.codePointAt(0)),
		[0x410, 0x457, 0x434, 0x430],
	);
});

test("ar/ko/uk localize the default across regional tags; pt/en/fr stay Latin", () => {
	for (const tag of ["ar", "ar-SA", "ar_EG.UTF-8"]) {
		assert.equal(localizeAidaDefaultName("Aida", tag), "آيدا");
	}
	for (const tag of ["ko", "ko-KR", "ko_KR.UTF-8"]) {
		assert.equal(localizeAidaDefaultName("Aida", tag), "아이다");
	}
	for (const tag of ["uk", "uk-UA"]) {
		assert.equal(localizeAidaDefaultName("Aida", tag), "Аїда");
	}
	for (const tag of [
		"pt",
		"pt-BR",
		"en",
		"en-US",
		"fr",
		"zh-CN",
		"ur",
		"xx-YY",
	]) {
		assert.equal(localizeAidaDefaultName("Aida", tag), "Aida");
	}
});

test("null/undefined/blank fall back to the locale's default, never blank", () => {
	for (const value of [null, undefined, "", "   ", "\t\n"]) {
		assert.equal(localizeAidaDefaultName(value, "ar"), "آيدا");
		assert.equal(localizeAidaDefaultName(value, "ko"), "아이다");
		assert.equal(localizeAidaDefaultName(value, "uk"), "Аїда");
		assert.equal(localizeAidaDefaultName(value, "en"), "Aida");
		assert.equal(localizeAidaDefaultName(value, "pt"), "Aida");
	}
});

test("custom names pass through completely unchanged in every locale", () => {
	const customs = ["Sarah", "민수", "Aida Smith", "Aida Chen", "  Sarah  "];
	for (const locale of ["ar", "ko", "uk", "pt", "en", "fr"]) {
		for (const name of customs) {
			assert.equal(localizeAidaDefaultName(name, locale), name);
		}
	}
});

test("omitted locale follows currentLocale() in step with t() on live switches", () => {
	try {
		for (const [locale, expected] of [
			["ar-SA", "آيدا"],
			["ko", "아이다"],
			["uk-UA", "Аїда"],
			["pt-BR", "Aida"],
			["en", "Aida"],
		]) {
			setLocale(locale);
			assert.equal(localizeAidaDefaultName("Aida"), expected);
			const sentence = t("ui.notices.aida.open_missing_session", {
				name: localizeAidaDefaultName("Aida"),
			});
			assert.ok(sentence.includes(expected), `${locale}: ${sentence}`);
			if (expected !== "Aida") {
				assert.ok(!sentence.includes("Aida"), `${locale}: ${sentence}`);
			}
			assert.ok(
				t("ui.notices.aida.open_missing_session", {
					name: localizeAidaDefaultName("Sarah"),
				}).includes("Sarah"),
			);
		}
	} finally {
		setLocale("en");
	}
});

test("resolveSeatName localizes default/blank display labels and keeps customs", () => {
	assert.equal(resolveSeatName("Aida", "ar"), "آيدا");
	assert.equal(resolveSeatName(null, "ar"), "آيدا");
	assert.equal(resolveSeatName(undefined, "ko"), "아이다");
	assert.equal(resolveSeatName("   ", "uk"), "Аїда");
	assert.equal(resolveSeatName("", "pt"), "Aida");
	assert.equal(resolveSeatName("  Nova  ", "ar"), "Nova");
	assert.equal(resolveSeatName("Aida", "pt"), "Aida");
	assert.equal(
		MINI_COPY.placeholder(resolveSeatName("Aida", "ko")),
		MINI_COPY.placeholder("아이다"),
	);
});
