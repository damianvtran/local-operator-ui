import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { resolveWorkerI18nCache } from "../test-i18n-cache.mjs";
import { createI18nPreloadPlugin } from "../test-i18n-preload.mjs";

/**
 * Native-script default persona name (`ar`/`ko`/`uk`) on the remaining
 * Aida-persona surfaces (operator decision 2026-12-25).
 *
 * WHAT THIS RUNS. Every helper and component below is the SHIPPED module bundled
 * by esbuild and EXECUTED — never a source-text pin:
 *   - `managedWakeShortLabel` / `managedWakeNote` and their components
 *     (`WakeManagedState` / `WakeManagedNote` in `run-detail-wakes.tsx`);
 *   - `meetAidaCopy` (`meet-aida-step.tsx`), called with raw `"Aida"` and with an
 *     already-localized name (`onboarding-modal.tsx` passes its own `aidaName`);
 *   - `aidaGreetFailure` / `aidaGreetHeldNotice` (`aida-control.ts` notices);
 *   - `AidaWakeStatus` across every phase/busy arm that interpolates `{name}`,
 *     rendered both to static markup and into a live JSDOM root across real
 *     `setLocale()` switches (`useI18nLocale` subscription).
 *
 * NON-VACUITY. A second bundle aliases `aida-name` to an identity pass-through
 * and runs the EXACT locale assertions below against it; they must throw in
 * `ar`/`ko`/`uk`. Custom names and `pt`/`en` outputs stay Latin/verbatim.
 *
 * The pre-merged i18n cache plugin is registered directly so direct
 * `node --test` runs also avoid bundling 14 MB of catalogue JSON (under CI's
 * `--import` preload `wrapEsbuildOptions` sees `lo-i18n-preload` and stands down).
 */

const root = fileURLToPath(new URL("../..", import.meta.url));

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
});
for (const key of Object.getOwnPropertyNames(dom.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis) continue;
	try {
		globalThis[key] = dom.window[key];
	} catch {
		// Skip accessors that cannot be read out of context.
	}
}
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");

// Shared client-render host for collecting labels (avoids SSR useLayoutEffect noise).
const labelHost = document.createElement("div");
document.body.appendChild(labelHost);
const labelRoot = createRoot(labelHost);

const i18nCache = resolveWorkerI18nCache();
const requireFromRoot = createRequire(
	fileURLToPath(new URL("../../package.json", import.meta.url)),
);

function entryContents() {
	return [
		'export { localizeAidaDefaultName } from "./src/renderer/src/shared/i18n/aida-name";',
		'export { t, setLocale, currentLocale } from "./src/i18n";',
		'export { managedWakeShortLabel, managedWakeNote, wakeConfirmTitle, wakeConfirmSentence } from "./src/renderer/src/features/chat/components/run-details/wake-controls-model";',
		'export { WakeManagedState, WakeManagedNote } from "./src/renderer/src/features/chat/components/run-details/run-detail-wakes";',
		'export { meetAidaCopy } from "./src/renderer/src/features/onboarding/components/steps/meet-aida-step";',
		'export { aidaGreetFailure, aidaGreetHeldNotice, aidaControlFailureCopy, AIDA_NO_PROVIDER_CODE, AIDA_DISABLED_CODE } from "./src/renderer/src/features/aida/aida-control";',
		'export { DesktopControlError } from "./src/renderer/src/shared/api/local-operator/desktop-api";',
		'export { AidaWakeStatus } from "./src/renderer/src/features/aida/aida-wake-status";',
	].join("\n");
}

async function buildAndLoad(extraPlugins = []) {
	const { outputFiles } = await build({
		stdin: { contents: entryContents(), resolveDir: root },
		bundle: true,
		platform: "node",
		format: "cjs",
		write: false,
		jsx: "automatic",
		mainFields: ["module", "main"],
		loader: {
			".css": "empty",
			".svg": "text",
			".png": "dataurl",
			".webp": "empty",
		},
		alias: {
			"@shared": `${root}/src/renderer/src/shared`,
			"@features": `${root}/src/renderer/src/features`,
			"@renderer": `${root}/src/renderer/src`,
			"@assets": `${root}/src/renderer/src/assets`,
		},
		external: ["react", "react-dom", "@tanstack/react-query"],
		define: { "import.meta.env": "{}" },
		plugins: [
			createI18nPreloadPlugin(i18nCache.cacheDir, i18nCache.locales),
			...extraPlugins,
		],
	});
	const loaded = { exports: {} };
	new Function("require", "module", "exports", outputFiles[0].text)(
		requireFromRoot,
		loaded,
		loaded.exports,
	);
	return loaded.exports;
}

const real = await buildAndLoad();

// Pass-through negative control: `localizeAidaDefaultName` returns its input.
const AIDA_NAME_SPECIFIER_FILTER = /aida-name$/;
const ALL_STUB_PATHS_FILTER = /.*/;
const passthrough = await buildAndLoad([
	{
		name: "aida-name-passthrough-stub",
		setup(builder) {
			builder.onResolve({ filter: AIDA_NAME_SPECIFIER_FILTER }, (args) =>
				args.path === "@shared/i18n/aida-name" ||
				args.path.endsWith("shared/i18n/aida-name")
					? { path: "stub", namespace: "aida-name-passthrough" }
					: undefined,
			);
			builder.onLoad(
				{ filter: ALL_STUB_PATHS_FILTER, namespace: "aida-name-passthrough" },
				() => ({
					contents:
						"export const localizeAidaDefaultName = (name) => (typeof name === 'string' && name.trim() !== '' ? name : 'Aida');",
					loader: "js",
				}),
			);
		},
	},
]);

after(() => {
	real.setLocale("en");
	passthrough.setLocale("en");
	act(() => {
		labelRoot.unmount();
	});
	labelHost.remove();
	dom.window.close();
	globalThis.window = undefined;
	globalThis.document = undefined;
	globalThis.IS_REACT_ACT_ENVIRONMENT = false;
});

const NATIVE_BY_LOCALE = { ar: "آيدا", ko: "아이다", uk: "Аїда" };
const ALL_NATIVE_FORMS = Object.values(NATIVE_BY_LOCALE);
const NATIVE_LOCALES = ["ar", "ko", "uk"];
const LATIN_LOCALES = ["pt", "en"];

/** All `{name}`-bearing labels across every touched surface for one `name`. */
function collectSurfaceStrings(m, name) {
	const noProvider = new m.DesktopControlError(
		409,
		"no provider",
		undefined,
		m.AIDA_NO_PROVIDER_CODE,
	);
	const genericFailure = new m.DesktopControlError(
		503,
		"backend exploded",
		undefined,
		"internal_error",
	);
	const renderIntoLabelHost = (element) => {
		act(() => {
			labelRoot.render(element);
		});
		return labelHost.textContent ?? "";
	};
	const renderWake = (props) =>
		renderIntoLabelHost(
			React.createElement(m.AidaWakeStatus, {
				name,
				onResume: () => {},
				onWake: () => {},
				onCheckAgain: () => {},
				...props,
			}),
		);
	const renderManaged = (Comp) =>
		renderIntoLabelHost(React.createElement(Comp, { name }));

	try {
		return [
			["managedWakeShortLabel", m.managedWakeShortLabel(name)],
			["managedWakeNote", m.managedWakeNote(name)],
			["wakeConfirmTitle/named", m.wakeConfirmTitle(true, name)],
			[
				"wakeConfirmSentence/named",
				m.wakeConfirmSentence({ named: true, name, head: "audit" }),
			],
			["WakeManagedState", renderManaged(m.WakeManagedState)],
			["WakeManagedNote", renderManaged(m.WakeManagedNote)],
			["meetAidaCopy/owed", m.meetAidaCopy(name, true).title],
			["meetAidaCopy/done", m.meetAidaCopy(name, false).title],
			[
				"aidaGreetFailure/account_required",
				m.aidaGreetFailure(noProvider, name)?.text ?? "",
			],
			[
				"aidaGreetFailure/open_fallback",
				m.aidaGreetFailure(genericFailure, name)?.text ?? "",
			],
			[
				"aidaGreetHeldNotice/held_other_window",
				m.aidaGreetHeldNotice({ held: true }, name) ?? "",
			],
			[
				"aidaGreetHeldNotice/paused_hello",
				m.aidaGreetHeldNotice({ paused: true, greeted: false }, name) ?? "",
			],
			...collectWakeLabels(renderWake),
		];
	} finally {
		// Leave nothing mounted so later setLocale calls never notify outside act().
		act(() => {
			labelRoot.render(null);
		});
	}
}

function collectWakeLabels(renderWake) {
	return [
		["wake/waking", renderWake({ phase: "waking" })],
		[
			"wake/thinking-foot",
			renderWake({
				phase: "thinking",
				footWorking: {
					activity: { kind: "thinking" },
					phase: "thinking",
					startedAt: Date.now(),
				},
			}),
		],
		["wake/thinking-shimmer", renderWake({ phase: "thinking" })],
		["wake/paused", renderWake({ phase: "paused" })],
		["wake/paused-busy", renderWake({ phase: "paused", busyAction: "resume" })],
		["wake/held", renderWake({ phase: "held" })],
		["wake/held-busy", renderWake({ phase: "held", busyAction: "wake" })],
		["wake/failed", renderWake({ phase: "failed" })],
		["wake/failed-busy", renderWake({ phase: "failed", busyAction: "wake" })],
		["wake/stalled", renderWake({ phase: "stalled" })],
	];
}

/** Shared assertions: reused verbatim against the pass-through stub bundle. */
function assertLocalizedSurfaces(m) {
	for (const locale of NATIVE_LOCALES) {
		m.setLocale(locale);
		const expected = NATIVE_BY_LOCALE[locale];
		for (const [label, text] of collectSurfaceStrings(m, "Aida")) {
			assert.ok(
				text.includes(expected),
				`${locale} ${label} must name ${expected}: ${text}`,
			);
			assert.ok(
				!text.includes("Aida"),
				`${locale} ${label} must not keep Latin Aida: ${text}`,
			);
			assert.ok(
				!text.includes("{name}"),
				`${locale} ${label} left {name}: ${text}`,
			);
		}
		// Blank default also falls back to the locale's native default.
		assert.ok(m.managedWakeShortLabel("").includes(expected));
		assert.ok(m.meetAidaCopy("", true).title.includes(expected));
	}
}

test("ar/ko/uk render native-script default Aida on every touched surface", () => {
	try {
		assertLocalizedSurfaces(real);
	} finally {
		real.setLocale("en");
	}
});

test("pt/en keep Latin Aida on every touched surface", () => {
	try {
		for (const locale of LATIN_LOCALES) {
			real.setLocale(locale);
			for (const [label, text] of collectSurfaceStrings(real, "Aida")) {
				assert.ok(
					text.includes("Aida"),
					`${locale} ${label} must keep Latin Aida: ${text}`,
				);
				for (const native of ALL_NATIVE_FORMS) {
					assert.ok(
						!text.includes(native),
						`${locale} ${label} must not use native form: ${text}`,
					);
				}
			}
		}
	} finally {
		real.setLocale("en");
	}
});

test("custom names pass through verbatim in every locale on every touched surface", () => {
	try {
		for (const locale of [...NATIVE_LOCALES, ...LATIN_LOCALES]) {
			real.setLocale(locale);
			for (const custom of ["Nora", "Max"]) {
				for (const [label, text] of collectSurfaceStrings(real, custom)) {
					assert.ok(
						text.includes(custom),
						`${locale} ${label} dropped custom ${custom}: ${text}`,
					);
					assert.ok(
						!text.includes("Aida"),
						`${locale} ${label} injected Aida beside custom name: ${text}`,
					);
					for (const native of ALL_NATIVE_FORMS) {
						assert.ok(
							!text.includes(native),
							`${locale} ${label} localized custom ${custom}: ${text}`,
						);
					}
				}
			}
		}
	} finally {
		real.setLocale("en");
	}
});

test("wakeConfirmTitle and wakeConfirmSentence localize named default and keep head/subject and unnamed branches", () => {
	try {
		for (const [locale, expected] of [
			["ar", "آيدا"],
			["ko", "아이다"],
			["uk", "Аїда"],
			["en", "Aida"],
			["pt", "Aida"],
		]) {
			real.setLocale(locale);
			const title = real.wakeConfirmTitle(true, "Aida");
			const sentence = real.wakeConfirmSentence({
				named: true,
				name: "Aida",
				head: "audit",
			});
			assert.ok(title.includes(expected), `${locale} title: ${title}`);
			assert.ok(sentence.includes(expected), `${locale} sentence: ${sentence}`);
			assert.ok(
				sentence.includes("audit"),
				`${locale} sentence kept head: ${sentence}`,
			);
			if (expected !== "Aida") {
				assert.ok(!title.includes("Aida") && !sentence.includes("Aida"));
			}
			// Custom names pass through; unnamed branches never name her.
			assert.ok(real.wakeConfirmTitle(true, "Nora").includes("Nora"));
			assert.ok(
				real
					.wakeConfirmSentence({ named: true, name: "Nora", head: "audit" })
					.includes("Nora"),
			);
			const unnamedTitle = real.wakeConfirmTitle(false, "Aida");
			const unnamedSentence = real.wakeConfirmSentence({
				named: false,
				name: "Aida",
				head: "audit",
			});
			for (const text of [unnamedTitle, unnamedSentence]) {
				assert.ok(!text.includes("Aida"), `${locale} unnamed: ${text}`);
				for (const native of ALL_NATIVE_FORMS) {
					assert.ok(!text.includes(native), `${locale} unnamed: ${text}`);
				}
			}
			assert.ok(unnamedSentence.includes("audit"));
		}
	} finally {
		real.setLocale("en");
	}
});

test("meetAidaCopy is idempotent on an already-localized name and keeps subtitles distinct", () => {
	try {
		for (const locale of NATIVE_LOCALES) {
			real.setLocale(locale);
			const native = NATIVE_BY_LOCALE[locale];
			const owed = real.meetAidaCopy(native, true);
			const done = real.meetAidaCopy(native, false);
			assert.deepEqual(owed, real.meetAidaCopy("Aida", true));
			assert.ok(owed.title.includes(native) && done.title.includes(native));
			assert.notEqual(owed.subtitle, done.subtitle);
			assert.ok(owed.subtitle.length > 0 && done.subtitle.length > 0);
		}
	} finally {
		real.setLocale("en");
	}
});

test("aida-control notice guards and open_fallback detail stay intact", () => {
	try {
		real.setLocale("ar");
		const disabled = new real.DesktopControlError(
			409,
			"disabled",
			undefined,
			real.AIDA_DISABLED_CODE,
		);
		assert.equal(real.aidaGreetFailure(disabled, "Aida"), null);
		assert.equal(
			real.aidaGreetHeldNotice(
				{ held: false, paused: true, greeted: true },
				"Aida",
			),
			null,
		);
		const failure = new real.DesktopControlError(
			503,
			"backend exploded",
			undefined,
			"internal_error",
		);
		const copy = real.aidaGreetFailure(failure, "Aida");
		assert.equal(copy?.kind, "error");
		assert.ok(copy.text.includes(real.aidaControlFailureCopy(failure)));
		assert.ok(copy.text.includes("آيدا") && !copy.text.includes("Aida"));
	} finally {
		real.setLocale("en");
	}
});

test("catalogue templates for composer waking placeholder and settings Aida guide localize {name}", () => {
	try {
		for (const locale of ["ar", "ko", "uk", "pt", "en"]) {
			real.setLocale(locale);
			const expected =
				locale in NATIVE_BY_LOCALE ? NATIVE_BY_LOCALE[locale] : "Aida";
			const name = real.localizeAidaDefaultName("Aida", locale);
			const strings = [
				real.t("ui.chat.composer.placeholder.aida_waking", { name }),
				real.t("ui.settings.aida_guide.title", { name }),
				real.t("ui.settings.aida_guide.description", { name }),
				real.t("ui.settings.aida_guide.action", { name }),
			];
			for (const text of strings) {
				assert.ok(text.includes(expected), `${locale}: ${text}`);
				if (expected !== "Aida") assert.ok(!text.includes("Aida"), text);
				assert.ok(!text.includes("{name}"));
			}
		}
	} finally {
		real.setLocale("en");
	}
});

test("live locale switches re-render mounted AidaWakeStatus and WakeManaged labels without remounting", async () => {
	real.setLocale("en");
	const container = document.createElement("div");
	document.body.appendChild(container);
	const rootNode = createRoot(container);
	const mount = (name) =>
		React.createElement(
			"div",
			null,
			React.createElement(real.AidaWakeStatus, { phase: "paused", name }),
			React.createElement(real.WakeManagedState, { name }),
			React.createElement(real.WakeManagedNote, { name }),
		);
	try {
		await act(async () => {
			rootNode.render(mount("Aida"));
		});
		assert.ok(container.textContent.includes("Aida"));

		for (const locale of ["ar", "ko", "uk", "pt", "en"]) {
			await act(async () => {
				real.setLocale(locale);
			});
			const text = container.textContent;
			if (locale in NATIVE_BY_LOCALE) {
				assert.ok(
					text.includes(NATIVE_BY_LOCALE[locale]),
					`${locale}: ${text}`,
				);
				assert.ok(!text.includes("Aida"), `${locale} kept Latin Aida: ${text}`);
			} else {
				assert.ok(text.includes("Aida"), `${locale}: ${text}`);
			}
		}

		// Prop-driven rename after live locale switches stays verbatim.
		await act(async () => {
			real.setLocale("ar");
			rootNode.render(mount("Nora"));
		});
		assert.ok(container.textContent.includes("Nora"));
		assert.ok(!container.textContent.includes("آيدا"));
		assert.ok(!container.textContent.includes("Aida"));
	} finally {
		await act(async () => {
			rootNode.unmount();
		});
		container.remove();
		real.setLocale("en");
	}
});

test("negative control: identity pass-through localizer makes the surface assertions fail", () => {
	// Stub sanity: under `ar` the pass-through helper really returns raw "Aida".
	passthrough.setLocale("ar");
	assert.equal(passthrough.localizeAidaDefaultName("Aida"), "Aida");
	assert.ok(passthrough.managedWakeShortLabel("Aida").includes("Aida"));
	assert.ok(!passthrough.managedWakeShortLabel("Aida").includes("آيدا"));

	// The exact assertions that pass on `real` must throw on `passthrough`.
	assert.throws(() => assertLocalizedSurfaces(passthrough));

	// Pass-through also leaks Latin Aida into default-label renders for ar/ko/uk.
	try {
		for (const locale of NATIVE_LOCALES) {
			passthrough.setLocale(locale);
			for (const [label, text] of collectSurfaceStrings(passthrough, "Aida")) {
				assert.ok(text.includes("Aida"), `${locale} ${label}: ${text}`);
				assert.ok(
					!text.includes(NATIVE_BY_LOCALE[locale]),
					`${locale} ${label} unexpectedly localized through stub: ${text}`,
				);
			}
		}
	} finally {
		passthrough.setLocale("en");
	}
});
