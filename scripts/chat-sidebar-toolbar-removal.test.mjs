import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/*
 * THE TOOLBAR REMOVAL CHANGES EXACTLY THREE CONTROLS AND NOTHING ELSE.
 *
 * The chat sidebar's toolbar band used to draw four icon buttons: Search,
 * View options, New agent or team and Open agent. The change removes Search,
 * New agent or team and Open agent for everyone; View options stays where it
 * was. This file proves that is the whole difference in the rendered markup.
 *
 *   before = `fixtures/chat-sidebar-today.before-toolbar-removal.golden.json`,
 *            the render recorded on `main` before the removal (kept verbatim,
 *            and never re-recorded);
 *   after  = `fixtures/chat-sidebar-today.golden.json`, the golden
 *            `chat-sidebar-today-identity.test.mjs` compares the real render
 *            with on every run.
 *
 * For every recorded case that draws the band, the three buttons are cut out of
 * `before` and the result has to be byte-equal to `after`; every case without
 * the band has to be byte-equal as it stands. The identity test then ties
 * `after` to the live component, so the chain is: live render == `after` ==
 * `before` minus the three buttons.
 *
 * NEGATIVE CONTROLS: cutting only two of the three, or cutting View options as
 * well, must NOT equal `after`. A comparison that passed either way would not
 * be measuring the removal.
 *
 * WHAT IT DOES NOT PROVE: pixels or CSS (the markup carries no layout), or the
 * popovers the removed buttons opened (they were closed in the render; their
 * absence is covered by the source assertions in `chat-sidebar-view.test.mjs`).
 */

const readGolden = (name) =>
	JSON.parse(
		readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"),
	);
const before = readGolden(
	"chat-sidebar-today.before-toolbar-removal.golden.json",
);
const after = readGolden("chat-sidebar-today.golden.json");

const SEARCH = "data-sidebar-search";
const CREATE = "data-sidebar-create";
const OPEN_AGENT = "data-sidebar-open-agent";
const VIEW_OPTIONS = "data-sidebar-view-options";
const REMOVED = [SEARCH, CREATE, OPEN_AGENT];

/** One `<button>` that carries `attribute`, with its icon; buttons never nest. */
const buttonWith = (attribute) =>
	new RegExp(
		`<button\\b[^>]*\\s${attribute}="true"[^>]*>(?:(?!</button>)[\\s\\S])*</button>`,
		"g",
	);

/** `html` without the buttons named, and how many of each were cut. */
function cut(html, attributes) {
	const counts = {};
	let out = html;
	for (const attribute of attributes) {
		out = out.replace(buttonWith(attribute), () => {
			counts[attribute] = (counts[attribute] ?? 0) + 1;
			return "";
		});
	}
	return { html: out, counts };
}

const hasBand = (html) => html.includes("data-sidebar-band");
const keys = Object.keys(before);
const bandKeys = keys.filter((key) => hasBand(before[key]));
const bandlessKeys = keys.filter((key) => !hasBand(before[key]));

test("the two goldens record the same cases", () => {
	assert.deepEqual(Object.keys(after), keys);
	assert.equal(bandKeys.length, 12, "cases that draw the band");
	assert.equal(bandlessKeys.length, 1, "cases that do not");
});

for (const key of bandKeys) {
	test(`only the three buttons differ: ${key}`, () => {
		const { html, counts } = cut(before[key], REMOVED);
		assert.deepEqual(
			counts,
			{ [SEARCH]: 1, [CREATE]: 1, [OPEN_AGENT]: 1 },
			"each removed control is cut exactly once",
		);
		assert.equal(html, after[key]);
		for (const attribute of REMOVED) {
			assert.ok(!after[key].includes(`${attribute}=`), `${attribute} remains`);
		}
		assert.equal(
			after[key].split(`${VIEW_OPTIONS}=`).length - 1,
			1,
			"View options stays, once",
		);
		// Still the right-aligned band, with no label or heading added to it.
		assert.ok(
			after[key].includes(
				'data-sidebar-band="true" class="mb-2 flex h-7 shrink-0 items-center justify-end gap-0.5"><button',
			),
		);
	});
}

for (const key of bandlessKeys) {
	test(`a case without the band is byte-equal: ${key}`, () => {
		assert.equal(after[key], before[key]);
		assert.deepEqual(cut(before[key], REMOVED).counts, {});
	});
}

test("negative control: cutting only two of the three does not reach the new render", () => {
	for (const key of bandKeys) {
		for (const kept of REMOVED) {
			const { html } = cut(
				before[key],
				REMOVED.filter((attribute) => attribute !== kept),
			);
			assert.notEqual(html, after[key], `${key}: ${kept} left in went unseen`);
			assert.ok(html.includes(`${kept}=`));
		}
	}
});

test("negative control: cutting View options as well does not reach the new render", () => {
	for (const key of bandKeys) {
		const { html } = cut(before[key], [...REMOVED, VIEW_OPTIONS]);
		assert.notEqual(html, after[key], key);
	}
});

test("negative control: an unrelated difference defeats the comparison", () => {
	const key = bandKeys[0];
	const { html } = cut(before[key], REMOVED);
	assert.notEqual(
		html.replace("Approve the deploy plan", "Approve"),
		after[key],
	);
	assert.ok(after[key].includes("Approve the deploy plan"));
});

test("proof: summary", () => {
	let controls = 0;
	for (const key of bandKeys) {
		const { counts } = cut(before[key], REMOVED);
		controls += Object.values(counts).reduce((a, b) => a + b, 0);
	}
	console.log(
		`toolbar removal: ${keys.length} recorded cases, ${bandKeys.length} draw the band ` +
			`(${controls} buttons cut: ${REMOVED.join(", ")}) and equal the new render; ` +
			`${bandlessKeys.length} without the band are byte-equal`,
	);
	assert.equal(controls, bandKeys.length * REMOVED.length);
});
