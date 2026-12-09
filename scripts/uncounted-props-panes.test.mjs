import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE RIGHT-SLOT PANE & OVERVIEW CARD LABELS (resize handle, workspace canvas
 * controls, Overview Card controls) stay keyed. They were once literal props
 * (`label="Resize canvas. ..."`, `closeLabel="Close run details"`): props the
 * scanner did not count. Minimal Chrome Redesign retired the separate
 * run-details/browser/console/code-review/asks right-slot panes in favor of the
 * unified `RightCanvas` + floating `OverviewCard`, so this pins the live call
 * sites across `chat-content.tsx`, `right-canvas.tsx`,
 * `right-canvas-tab-strip.tsx`, `overview-card.tsx`, and `chat-header.tsx`.
 *
 * WHY THIS IS NOT A MOUNTED-COMPONENT TEST. `ChatContent` needs the canonical
 * stream and cannot be mounted in node (`ask-open-render.test.mjs` records the
 * same limit), so the call sites are pinned by SOURCE (comments stripped) and
 * the keys are resolved through the REAL runtime and the REAL shipped French
 * catalogue. What this proves: every label routes through its key, the key
 * resolves to the locale's value, and English stays character-identical. What
 * it does not: pixels, or that the divider paints the string (the divider
 * forwards `label` to `aria-label`, covered by its own suites).
 *
 * The negative control rewrites one call site back to its literal in the
 * source text and shows the pin goes red.
 */

const CHAT_CONTENT_SOURCE =
	"src/renderer/src/features/chat/components/chat-content.tsx";
const RIGHT_CANVAS_SOURCE =
	"src/renderer/src/features/chat/components/canvas/right-canvas.tsx";
const RIGHT_CANVAS_STRIP_SOURCE =
	"src/renderer/src/features/chat/components/canvas/right-canvas-tab-strip.tsx";
const OVERVIEW_CARD_SOURCE =
	"src/renderer/src/features/chat/components/overview/overview-card.tsx";
const CHAT_HEADER_SOURCE =
	"src/renderer/src/features/chat/components/chat-header.tsx";
const COMMENTS = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

/** [sourcePath, key, English the literal carried]. */
const PANE_SITES = [
	[
		CHAT_CONTENT_SOURCE,
		"ui.common.layout.chat_layout.resize_canvas_double_click_resets_the_shared_pane_width",
		"Resize canvas. Double-click resets the shared pane width.",
	],
	[RIGHT_CANVAS_SOURCE, "ui.canvas.shell.canvas", "Canvas"],
	[
		RIGHT_CANVAS_STRIP_SOURCE,
		"ui.canvas.right_strip.close_canvas",
		"Close workspace",
	],
	[
		RIGHT_CANVAS_STRIP_SOURCE,
		"ui.canvas.right_strip.tablist_label",
		"Workspace tabs",
	],
	[
		RIGHT_CANVAS_STRIP_SOURCE,
		"ui.canvas.right_strip.new_tab",
		"New workspace tab",
	],
	[
		OVERVIEW_CARD_SOURCE,
		"ui.chat.overview.region_label",
		"Conversation overview",
	],
	[OVERVIEW_CARD_SOURCE, "ui.chat.overview.minimize", "Minimize overview"],
	[OVERVIEW_CARD_SOURCE, "ui.chat.overview.expand", "Expand overview"],
	[OVERVIEW_CARD_SOURCE, "ui.chat.overview.customize", "Customize sections"],
	[
		CHAT_HEADER_SOURCE,
		"ui.chat.header.close_workspace_pane",
		"Close workspace pane",
	],
	[
		CHAT_HEADER_SOURCE,
		"ui.chat.header.open_workspace_pane",
		"Open workspace pane",
	],
];

const bundle = await build({
	stdin: {
		contents: 'export * as i18n from "./src/i18n";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const { i18n } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const catalogue = (locale, file) =>
	JSON.parse(
		readFileSync(`src/i18n/catalogues/${locale}/${file}.json`, "utf8"),
	);

/** The pin: `source` uses `key` through `t(` and carries no `literal` prop value. */
function pinFailures(source, keys) {
	const stripped = source.replace(COMMENTS, "");
	const failures = [];
	for (const [key, english] of keys) {
		if (!stripped.includes(key)) failures.push(`${key} is not used`);
		if (stripped.includes(`"${english}"`))
			failures.push(`"${english}" is a literal again`);
	}
	return failures;
}

test("every pane label routes through a key, and no literal remains", () => {
	const bySource = new Map();
	for (const [sourcePath, key, english] of PANE_SITES) {
		const list = bySource.get(sourcePath) ?? [];
		list.push([key, english]);
		bySource.set(sourcePath, list);
	}
	const failures = [];
	for (const [sourcePath, entries] of bySource) {
		for (const failure of pinFailures(
			readFileSync(sourcePath, "utf8"),
			entries,
		)) {
			failures.push(`${sourcePath}: ${failure}`);
		}
	}
	assert.deepEqual(failures, []);
});

test("English is character-identical to the literal each call site carried", () => {
	i18n.setLocale("en");
	for (const [, key, english] of PANE_SITES) {
		assert.equal(i18n.t(key), english, `${key} English drifted`);
	}
});

test("French renders the shipped catalogue value for every key that has one", () => {
	const shipped = {
		...catalogue("fr", "ui.common.layout"),
		...catalogue("fr", "ui.canvas"),
		...catalogue("fr", "ui.chat.overview"),
		...catalogue("fr", "ui.chat.header"),
	};
	// `ui.canvas.shell.canvas` is the intentional French loanword "Canvas".
	const translated = PANE_SITES.filter(
		([, key, english]) => key in shipped && shipped[key] !== english,
	);
	// Not vacuous: every pane/overview/canvas control label ships translated in
	// French, and a catalogue edit that dropped them all must fail here.
	assert.ok(translated.length >= 8, `only ${translated.length} shipped in fr`);
	i18n.setLocale("fr");
	try {
		for (const [, key, english] of translated) {
			assert.equal(i18n.t(key), shipped[key]);
			assert.notEqual(i18n.t(key), english, `${key} is still English in fr`);
		}
	} finally {
		i18n.setLocale("en");
	}
});

test("negative control: a reverted call site fails the pin", () => {
	const source = readFileSync(CHAT_CONTENT_SOURCE, "utf8");
	const reverted = source.replace(
		/label=\{t\(\s*"ui\.common\.layout\.chat_layout\.resize_canvas_double_click_resets_the_shared_pane_width",?\s*\)\}/,
		'label="Resize canvas. Double-click resets the shared pane width."',
	);
	assert.notEqual(reverted, source);
	const failures = pinFailures(
		reverted,
		PANE_SITES.filter(([path]) => path === CHAT_CONTENT_SOURCE).map(
			([, key, english]) => [key, english],
		),
	);
	assert.ok(failures.length > 0);
	assert.ok(
		failures.some((line) =>
			line.includes(
				"Resize canvas. Double-click resets the shared pane width.",
			),
		),
	);
});
