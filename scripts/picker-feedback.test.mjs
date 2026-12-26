/**
 * The model picker's feedback contract, executable.
 *
 *     node --test scripts/picker-feedback.test.mjs
 *
 * The operator's report was "insufficient feedback on hover, click, etc to
 * indicate that the model selection change has happened". The design audit
 * measured it: the active row's ground was the dialog's own ground (1.000:1,
 * ΔE00 0.00), so hover, the keyboard highlight and "which row will Enter pick"
 * were all invisible; a per-provider listing failure replaced 1450 usable rows
 * with 21 provider names; and an in-flight pick said only "Working" while a
 * cold backend bind ran 1.1-4.2 s.
 *
 * What this file asserts, and HOW, is a deliberate half of the surface:
 *
 *   - the ROW is rendered for real (`renderToStaticMarkup` over the shipped
 *     `PickerRow`), so the ground classes, the ARIA state and the picked mark
 *     are read off the component's own output rather than off a constant;
 *   - the DECISIONS the component runs — the pointer/pick transitions, the body
 *     state, the footer's two labels, the catalogue's partial-vs-total failure
 *     — are asserted on the same exported functions the component calls, which
 *     is the discipline `usage-view-model.ts` and `session-model.ts` follow;
 *   - the WIRING that a bundle cannot reach (which prop the adapter passes,
 *     where the optimistic paint sits relative to the await) is pinned as
 *     source text, exactly as `contrast-contract.mjs`'s `STRUCTURAL_CALL_SITES`
 *     and `session-status.test.mjs`'s picker check pin theirs.
 *
 * What it does NOT prove: that any of it is VISIBLE. Contrast and layout are
 * the theme gates' and the rendered frames' job (docs/evidence/
 * model-picker-feedback), and this file would stay green if every palette
 * collapsed to one colour. It also cannot prove the two-theme palette
 * divergence this change deliberately navigated around — see the note in
 * `contrast-contract.mjs` on the row's ground.
 *
 * Colours are asserted as ROLES and CLASSES, never as hexes: the same rule the
 * branding contract states, and the reason a palette edit must not be able to
 * break this file while a class edit must.
 */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { contractSource } from "./contrast-contract-source.mjs";

const ROOT = process.cwd();

/*
 * React and react-dom stay OUT of the bundle, so the module under test uses
 * this process's own React — the one `renderToStaticMarkup` below is holding. A
 * second bundled copy would render a tree from a different React and quietly
 * test nothing (hook dispatchers and element symbols are per-instance).
 *
 * `packages: "external"` keeps every package import bare, and the bundle is
 * therefore written to a real file rather than handed to `import()` as a
 * `data:` URL: a bare specifier cannot be resolved from a data URL, which the
 * three files that external React get away with only because their modules
 * import React's TYPES and emit nothing. A file under `node_modules/.cache/`
 * resolves exactly what this process resolves, to the same paths, therefore to
the same React instance. */
const CACHE = join(ROOT, "node_modules/.cache/picker-feedback");
const bundleInto = async (name, contents) => {
	const bundle = await build({
		stdin: { contents, resolveDir: ROOT },
		bundle: true,
		format: "esm",
		platform: "node",
		jsx: "automatic",
		packages: "external",
		loader: { ".css": "empty" },
		// The renderer's own aliases, from `electron.vite.config.js`.
		alias: {
			"@shared": resolve("src/renderer/src/shared"),
			"@features": resolve("src/renderer/src/features"),
			"@renderer": resolve("src/renderer/src"),
		},
		write: false,
	});
	mkdirSync(CACHE, { recursive: true });
	const file = join(CACHE, `${name}.mjs`);
	writeFileSync(file, bundle.outputFiles[0].text);
	return import(pathToFileURL(file).href);
};

const { t, setLocale } = await bundleInto(
	"i18n-runtime",
	'export { t } from "./src/i18n/messages"; export { setLocale } from "./src/i18n/locale";',
);
setLocale("en");
const PICKER_COPY = "ui.chat.pickers.destination_pickers";

const {
	PickerRow,
	PICKER_LIST_INITIAL,
	pickerListReducer,
	pickerBodyKind,
	pickerFooterHint,
	pickerModelDetail,
	pickerModelDetailLine,
	modelRailWidthClass,
	pickerPrimaryLabel,
	pickerPlacement,
	filterPickerOptions,
} = await bundleInto(
	"picker-host",
	`
	export {
		PickerRow,
		PICKER_LIST_INITIAL,
		pickerListReducer,
		pickerBodyKind,
		pickerFooterHint,
		pickerModelDetail,
		pickerModelDetailLine,
		modelRailWidthClass,
		pickerPrimaryLabel,
		pickerPlacement,
		filterPickerOptions,
	} from "./src/renderer/src/features/chat/pickers/picker-host";
`,
);

/*
 * The MODEL picker's own rule, bundled separately because it is a separate
 * module — the model picker is the only surface that opts into it, and the
 * default filter above is asserted in the same file to still be the default.
 */
const {
	modelPickerMatchKey,
	matchModelPickerOptions,
	matchModelPickerSearchFlat,
} = await bundleInto(
	"model-picker-match",
	`
	export {
		modelPickerMatchKey,
		matchModelPickerOptions,
		matchModelPickerSearchFlat,
	} from "./src/renderer/src/features/chat/pickers/model-picker-match";
`,
);

const {
	catalogueListing,
	catalogueSelectorOf,
	connectProviderForSelector,
	drawnCatalogue,
	failedProviders,
	providerListingNotice,
	rowAuthOf,
	scopeCatalogue,
} = await bundleInto(
	"catalogue-listing",
	`
	export { catalogueListing, catalogueSelectorOf, connectProviderForSelector, drawnCatalogue, failedProviders, providerListingNotice, rowAuthOf, scopeCatalogue } from "./src/renderer/src/features/chat/pickers/model-catalogue-listing";
`,
);

const { modelSelector, frontendNamesModel } = await bundleInto(
	"session-model",
	`
	export { frontendNamesModel, modelSelector } from "./src/renderer/src/features/chat/session-status/session-model";
`,
);

/*
 * The fast picker's decision (UX round 1, U2), bundled from its own module for
 * the same reason the model rule is: the component calls it, so the cases
 * below pin what the component runs.
 */
const { fastPickerOptions } = await bundleInto(
	"fast-picker-options",
	`
	export { fastPickerOptions } from "./src/renderer/src/features/chat/pickers/fast-picker-options";
`,
);

const source = (rel) =>
	readFileSync(join(ROOT, "src/renderer/src", rel), "utf8");

/* ------------------------------------------------------------ the row */

const OPTION = {
	value: "anthropic/claude-opus-5",
	label: "Claude Opus 5",
	description: "anthropic",
	meta: "200k",
};

const rowHtml = (over = {}) =>
	renderToStaticMarkup(
		createElement(PickerRow, {
			id: "opt-0",
			option: OPTION,
			index: 0,
			isActive: false,
			isHovered: false,
			isPicked: false,
			onHover: () => {},
			onPick: () => {},
			...over,
		}),
	);

/** The row's own class list, off the rendered element. */
const classesOf = (html) =>
	html.match(/^<div[^>]*\bclass="([^"]*)"/)?.[1] ?? "";

test("the active row's ground is not the ground it is drawn on", () => {
	/*
	 * The defect D1 is exactly this comparison, so the test states it as one:
	 * the dialog's ground, read from the component that draws it, must not be
	 * the class the active row paints.
	 */
	const dialog = source("shared/components/ui/dialog.tsx");
	assert.match(
		dialog,
		/bg-elevated/,
		"the dialog's ground is `elevated`; if that moved, this test's premise did too",
	);

	const active = classesOf(rowHtml({ isActive: true }));
	assert.match(active, /\bbg-sunken\b/, "the active row paints a ground");
	assert.doesNotMatch(
		active,
		/\bbg-elevated\b/,
		"the active row cannot paint the dialog's own ground — that is 1.000:1 and ΔE00 0.00",
	);
});

test("the pointer's and the in-flight mark carry a floored role, not only a wash", () => {
	/*
	 * Design D12, stated as the role rather than as the class string.
	 *
	 * The pointer's tint is `accent-wash`, which collapses onto the dialog's own
	 * ground in obsidian (ΔE00 0.77) and is weak in three more themes — so a
	 * wash-only mark was NO mark at all in the theme the audit measured, which is
	 * the operator's original report surviving the fix. The structural half is
	 * `outline-control`: a role the contrast contract asserts at 3:1 against this
	 * same ground (`picker row pointer mark`), so the mark cannot be washed away
	 * by a palette. This test asserts the row RENDERS that role; the palette's
	 * half of the claim is the contract's, because a colour table cannot see a
	 * class and this file cannot see a palette (see the header).
	 */
	const hovered = classesOf(rowHtml({ isHovered: true }));
	assert.match(
		hovered,
		/\boutline-control\b/,
		"the pointer's mark carries a structural role; the wash alone is invisible in obsidian",
	);
	assert.match(
		hovered,
		/\bbg-accent-wash\b/,
		"and keeps the tint where it reads",
	);

	const picked = classesOf(rowHtml({ isPicked: true }));
	assert.match(
		picked,
		/\boutline-control\b/,
		"the in-flight row keeps its mark even after the pointer leaves it",
	);

	const idle = classesOf(rowHtml());
	assert.doesNotMatch(
		idle,
		/\boutline-control\b|\bbg-accent-wash\b|\bbg-sunken\b/,
		"an untouched row is still pixel-identical to the dialog",
	);

	// The contract is asserted here as well as in the theme gate, because a
	// palette edit cannot hide behind a green test and a class edit cannot hide
	// behind a green colour table: the two halves fail independently.
	const contract = contractSource();
	assert.match(
		contract,
		/picker row pointer mark/,
		"the mark's role is asserted against the dialog's own ground in the theme gate",
	);
	assert.match(
		contract,
		/outline-solid outline-1 -outline-offset-1 outline-control/,
		"and the call site that renders it is pinned there too",
	);
});

test("the pointer's mark and the keyboard's mark are different states", () => {
	const hovered = rowHtml({ isHovered: true });
	const active = rowHtml({ isActive: true });
	assert.notEqual(
		classesOf(hovered),
		classesOf(active),
		"hover and the keyboard highlight must be distinguishable, or the user cannot tell which row Enter picks",
	);
	assert.match(classesOf(hovered), /\bbg-accent-wash\b/);
	assert.match(classesOf(active), /\bbg-sunken\b/);

	// D2's third case, and the one that reads wrongly if the two rules are not
	// exclusive: the pointer resting on the row the keyboard has ALSO selected
	// must not paint the pointer's tint on top of the selection ground, or the
	// dormant mark looks like the live one.
	assert.doesNotMatch(
		classesOf(rowHtml({ isHovered: true, isActive: true })),
		/\bbg-accent-wash\b/,
		"the pointer's tint is dropped on the row that already carries the selection",
	);

	// The pointer must not claim the selection: `aria-selected` is the keyboard's
	// row, and it is what a screen reader announces as "the row Enter picks".
	assert.match(hovered, /aria-selected="false"/);
	assert.match(active, /aria-selected="true"/);
	assert.match(hovered, /data-hovered="true"/);
	assert.doesNotMatch(active, /data-hovered/);
});

test("the pointer clears on leave; the picked mark survives it", () => {
	/*
	 * Two distinct lifetimes, which is the whole of D2/D3: leaving the list
	 * clears the POINTER's mark, and only the operation settling clears the
	 * PICKED one. Reverting to one `active` state — what the component did
	 * before — makes the first assertion impossible to satisfy: the highlight
	 * could no longer clear without also moving the selection.
	 */
	let state = pickerListReducer(PICKER_LIST_INITIAL, {
		type: "hover",
		index: 4,
	});
	assert.equal(state.hovered, 4);

	state = pickerListReducer(state, { type: "pick", value: OPTION.value });
	assert.deepEqual(state, { hovered: 4, picked: OPTION.value });

	state = pickerListReducer(state, { type: "leave" });
	assert.equal(state.hovered, null, "leaving the list clears the pointer");
	assert.equal(state.picked, OPTION.value, "and does not clear the pick");

	state = pickerListReducer(state, { type: "settle" });
	assert.equal(state.picked, null, "the operation settling clears the mark");
	assert.equal(
		pickerListReducer(state, { type: "reset" }),
		PICKER_LIST_INITIAL,
		"re-opening the picker clears both",
	);
});

test("the picked row carries a mark, in the meta slot, until it settles", () => {
	const idle = rowHtml();
	const picked = rowHtml({ isPicked: true });
	assert.match(idle, /200k/, "the row's meta slot is the machine detail");
	assert.doesNotMatch(
		picked,
		/200k/,
		"the mark REPLACES the meta slot rather than sitting beside it, so the row cannot change height while the answer is pending",
	);
	// The default names the change generically; an adapter that knows what it is
	// doing passes its own words (`/model` passes "Switching the model").
	assert.match(picked, /Applying the change/);
	assert.match(
		rowHtml({ isPicked: true, busyLabel: "Switching the model" }),
		/Switching the model/,
		"the adapter's own words reach the announcement",
	);
	// A visible spinner is not enough on its own: `Spinner` only carries meaning
	// in the accessibility tree when it is given a label.
	assert.match(picked, /role="status"/);
	assert.doesNotMatch(
		idle,
		/role="status"/,
		"nothing is in flight before a pick",
	);
});

/* --------------------------------------------------------- the footer */

test("the footer never advertises controls that do nothing, and names the pick", () => {
	assert.equal(
		pickerFooterHint({ busy: false, hasList: true, rowCount: 0 }),
		"Esc closes",
		"with no rows there is nothing to move through (design D6)",
	);
	assert.equal(
		pickerFooterHint({ busy: false, hasList: false, rowCount: 0 }),
		"Esc closes",
	);
	assert.equal(
		pickerFooterHint({ busy: false, hasList: true, rowCount: 12 }),
		"Arrows move, Enter picks, Esc closes",
	);
	assert.match(
		pickerFooterHint({ busy: true, hasList: true, rowCount: 12 }),
		/Applying the change/,
		"'Working' alone is not feedback for a 1.1-4.2 s wait (D3/U2)",
	);
	assert.match(
		pickerFooterHint({
			busy: true,
			hasList: true,
			rowCount: 12,
			busyText: "Switching the model…",
		}),
		/Switching the model/,
		"the adapter names the change; 'the backend' is the implementation's noun (D14)",
	);

	/*
	 * UX U1, as the invariant rather than as a suggestion: the row Enter acts on
	 * can be scrolled out of view — the audit scrolled 1800px and picked a row
	 * 1492px above the fold — so the footer NAMES that row. Hover does not steer
	 * it (design D2), so a word is the only thing that can say which row the key
	 * is about while the pointer rests elsewhere.
	 */
	assert.equal(
		pickerFooterHint({
			busy: false,
			hasList: true,
			rowCount: 12,
			activeLabel: "GPT-5.6 Sol",
		}),
		"Arrows move · Enter picks GPT-5.6 Sol · Esc closes",
	);

	/*
	 * D2: Enter on a needs-sign-in row OPENS CONNECT, so the footer must name
	 * the verb the key actually performs — the sentence and the pick read the
	 * same fact (the option's own `action`), or one of them is lying about the
	 * other.
	 */
	assert.equal(
		pickerFooterHint({
			busy: false,
			hasList: true,
			rowCount: 12,
			activeLabel: "GLM-5.2",
			activeConnectProvider: "zai",
		}),
		"Arrows move · Enter connects zai · Esc closes",
	);
});

test("the model detail line joins context and price in one localized sentence", () => {
	const option = (model) => ({
		value: "p",
		label: "Model",
		model: { provider: "p", providerName: "P", ...model },
	});
	const priced = pickerModelDetail(
		option({
			window: "1m",
			price: "$0.3/1.2",
			context: undefined,
		}),
	);
	assert.equal(priced.visible, "Context window: 1m · $0.3/1.2 per 1M tokens");
	assert.equal(
		priced.sr,
		"Context window: 1m · Input and output prices per million tokens: $0.3/1.2",
		"the accessible detail spells out the input/output pair AND the context, REPLACING the abbreviated visible phrase (review round 1, R-NIT-2)",
	);
	// ONE announcement of the price, not two: the abbreviated visible phrase is
	// not repeated inside the screen-reader sentence and the pair appears once.
	assert.equal(priced.sr.split("$0.3/1.2").length - 1, 1);
	assert.doesNotMatch(priced.sr, /per 1M tokens/);
	const priceOnly = pickerModelDetail(option({ price: "$0.3/1.2" }));
	assert.equal(priceOnly.visible, "$0.3/1.2 per 1M tokens");
	assert.equal(
		priceOnly.sr,
		"Input and output prices per million tokens: $0.3/1.2",
		"with no context window the expanded price sentence stands alone",
	);
	const free = pickerModelDetail(option({ window: "200k", price: "free" }));
	assert.equal(free.visible, "Context window: 200k · free");
	assert.equal(
		free.sr,
		null,
		"free is never expanded or given a per-1M suffix",
	);
	const usage = pickerModelDetail(option({ price: "usage-based" }));
	assert.equal(usage.visible, "usage-based");
	assert.equal(usage.sr, null);
	const windowOnly = pickerModelDetail(option({ window: "400k" }));
	assert.equal(windowOnly.visible, "Context window: 400k");
	const empty = pickerModelDetail(option({}));
	assert.equal(empty.visible, "", "missing values stay absent");
	assert.equal(pickerModelDetail(undefined).visible, "");
	assert.equal(
		t("ui.chat.pickers.models.connect_action", { provider: "OpenRouter" }),
		"Enter connects OpenRouter",
	);
	assert.equal(
		t("ui.chat.pickers.models.provider_total", {
			provider: "OpenRouter",
			count: 1,
		}),
		"OpenRouter, 1 model",
	);
	assert.equal(
		t("ui.chat.pickers.models.provider_total", {
			provider: "OpenRouter",
			count: 30,
		}),
		"OpenRouter, 30 models",
	);
});

test("closing while busy is called Close, not Cancel", () => {
	// The dialog closing does not cancel the operation the owner is already
	// performing, so the word has to describe what the control does (D3), and
	// it is the same word the Esc hint uses — one action, one name (D15).
	assert.equal(pickerPrimaryLabel({ busy: true, result: null }), "Close");
	assert.equal(pickerPrimaryLabel({ busy: false, result: null }), "Close");
	assert.equal(
		pickerPrimaryLabel({
			busy: false,
			result: { tone: "success", text: "ok" },
		}),
		"Done",
	);
	assert.equal(
		pickerPrimaryLabel({ busy: false, result: { tone: "error", text: "no" } }),
		"Close",
	);
	assert.equal(
		pickerPrimaryLabel({
			busy: false,
			result: { tone: "warning", text: "refused" },
		}),
		"Close",
	);
});

/* ------------------------------------------- the keyboard's row (U1/U2) -- */

/** A filtered option list, as the host builds one. */
const options = (values, current = null) =>
	values.map((value) => ({ value, label: value, current: value === current }));

test("a re-list that moves every row leaves the highlight on the user's row", () => {
	/*
	 * UX U1, and it is the defect this change made the default path: the
	 * automatic provider listing lands ~2.3 s after the dialog opens and the
	 * cadence re-lists every 15 minutes, so the option list moves under the user
	 * repeatedly. The old rule re-placed the highlight on the CURRENT MODEL
	 * whenever the list changed identity and no query was typed — measured with
	 * the highlight on row 3 and the footer reading `Enter picks Anthropic:
	 * Claude Haiku 4.5`, then back on row 0 and `Enter picks Claude Opus 5`.
	 *
	 * The fixture is the same rows ROTATED by one, which is the sharpest form of
	 * the case: an index-held highlight follows the slot, a row-held one follows
	 * the model, and the two answers differ in a way the assertion can see.
	 */
	const rows = options(
		[
			"claude-opus-5",
			"claude-sonnet-5",
			"claude-haiku-4-5",
			"gpt-5.4",
			"gemma-4",
		],
		"claude-opus-5",
	);
	const landed = [rows[4], ...rows.slice(0, 4)];
	const placed = pickerPlacement({
		options: landed,
		held: "gpt-5.4",
		active: 3,
		query: "",
		queryChanged: false,
		steered: true,
	});
	assert.equal(placed.held, "gpt-5.4");
	assert.equal(
		landed[placed.index].value,
		"gpt-5.4",
		"the row the user chose keeps the highlight, wherever the landing put it",
	);
	assert.notEqual(
		landed[placed.index].current,
		true,
		"and the highlight did NOT go back to the current model, which is exactly what the old rule did",
	);
	assert.equal(
		placed.retargeted,
		undefined,
		"nothing went missing, so this pass has nothing to say - and `undefined` rather than `null` is the whole of round 2's U2 fix: `null` CLEARS the sentence, and the pass that re-places the highlight on the survivor runs one render after the pass that named it, so clearing there is how a correct rule shipped a message no user ever saw",
	);
	assert.equal(placed.steered, true, "and the row is still the user's");
});

test("a row that vanishes under the user's highlight is named, not silently replaced", () => {
	/*
	 * UX U2: the row set can change under the user by design now, and the old
	 * clamp moved the highlight to whatever occupied the slot — so Enter acted on
	 * a model the user never chose, with nothing on screen saying so. When the
	 * row is gone the placement still happens (a picker with no highlight would
	 * be worse), but it is STATED.
	 */
	const rows = options(["claude-opus-5", "claude-sonnet-5"], "claude-opus-5");
	const gone = pickerPlacement({
		options: rows,
		held: "claude-opus-5.5",
		active: 2,
		query: "opus",
		queryChanged: false,
		steered: true,
	});
	assert.equal(gone.index, 1);
	assert.equal(gone.held, "claude-sonnet-5");
	assert.deepEqual(
		gone.retargeted,
		{ lost: "claude-opus-5.5", label: "claude-sonnet-5" },
		"Enter's new target is named, because the row it was on is gone - and the ROW it is about travels with the words, so a later pass can tell when the sentence stops being true (UX U7)",
	);

	/*
	 * And the other direction, which must NOT be said: a row the user never
	 * steered was never theirs, so a landing that moves the component's own
	 * placement is not a retarget.
	 */
	const untouched = pickerPlacement({
		options: rows,
		held: "claude-opus-5.5",
		active: 2,
		query: "opus",
		queryChanged: false,
		steered: false,
	});
	assert.equal(
		untouched.retargeted,
		undefined,
		"a row the user never steered is not a retarget, and a landing that moves the component's own placement says nothing either way",
	);

	/*
	 * And the third state's OTHER edge: typing is the user's own act and IS the
	 * case that clears it, because the list they asked for needs no explanation.
	 */
	const typedAway = pickerPlacement({
		options: rows,
		held: "claude-opus-5.5",
		active: 2,
		query: "claude",
		queryChanged: true,
		steered: true,
	});
	assert.equal(typedAway.retargeted, null);

	/*
	 * U7, AND THE TWO WAYS THE SENTENCE STOPS BEING TRUE. Both are decided here,
	 * in the rule that knows the list, the query's change and the sentence at
	 * once - no second mechanism beside it.
	 *
	 * (a) The row it is about is LISTED AGAIN. That is what the user's own
	 * recovery control produces: the provider listing answers and the row the
	 * sentence calls missing is on screen. Measured on the shipped component
	 * (`scripts/picker-host-selection.test.mjs`) as well as here.
	 */
	const recovered = pickerPlacement({
		options: [
			rows[0],
			options(["claude-opus-5.5"], "claude-opus-5")[0],
			rows[1],
		],
		held: "claude-sonnet-5",
		active: 1,
		query: "opus",
		queryChanged: false,
		steered: true,
		retarget: { lost: "claude-opus-5.5", label: "claude-sonnet-5" },
	});
	assert.equal(
		recovered.retargeted,
		null,
		"the sentence goes the moment the row it is about is listed again - it is a claim about a missing row",
	);
	assert.equal(
		recovered.held,
		"claude-sonnet-5",
		"and the highlight is NOT hopped back onto the recovered row: the user has been told what Enter sends, and a second unbidden move of their selection is the defect U1 exists to prevent",
	);

	/*
	 * (a2) THE CORNER, found from both directions in the confirmation round
	 * (code review MINOR-1 = UX U8), and the reason `heldIndex >= 0` is part of
	 * the retirement's guard. ONE pass can do both things at once - the row the
	 * sentence is about comes BACK while the row the highlight is on goes away -
	 * and that is ordinary rather than exotic, because a re-list answers with a
	 * different SET of rows each time. Retiring on that pass without the held
	 * row's survival returned before the branch below could name the new landing,
	 * so the footer fell back to the plain hint on the one pass where Enter
	 * started sending a row the user never chose. The sentence goes only when
	 * there is nothing to announce; otherwise the pass falls through to the
	 * branch that set it.
	 */
	const swapped = pickerPlacement({
		options: options(["claude-opus-5.5"]),
		held: "claude-opus-5",
		active: 0,
		query: "opus",
		queryChanged: false,
		steered: true,
		retarget: { lost: "claude-opus-5.5", label: "claude-opus-5" },
	});
	assert.deepEqual(
		swapped.retargeted,
		{ lost: "claude-opus-5", label: "claude-opus-5.5" },
		"the sentence about the recovered row is REPLACED, in the same pass, by one naming the row that just went - retiring it here would take the announcement away",
	);
	assert.equal(
		swapped.held,
		"claude-opus-5.5",
		"and the highlight is on the row the new sentence names",
	);

	/*
	 * (b) The user's own typing, in the case round 3 measured: the row the
	 * sentence would keep SURVIVES the filter. The highlight staying put is the
	 * highlight's business; the sentence is a separate claim, and typing is the
	 * user saying they are done with the explanation.
	 */
	const retyped = pickerPlacement({
		options: [rows[1], options(["claude-sonnet-5"], "claude-opus-5")[0]],
		held: "claude-sonnet-5",
		active: 1,
		query: "sonnet",
		queryChanged: true,
		steered: true,
		retarget: { lost: "claude-opus-5.5", label: "claude-sonnet-5" },
	});
	assert.equal(
		retyped.retargeted,
		null,
		"typing retires the sentence even when the row it names survives the filter (round 3, the clearing minor)",
	);
	assert.equal(
		retyped.held,
		"claude-sonnet-5",
		"and the held row keeps the highlight, as it always has across a query change",
	);
});

test("typing is the user's own act, so it re-places without a message", () => {
	const rows = options(
		["claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5"],
		"claude-sonnet-5",
	);
	const typed = pickerPlacement({
		options: rows,
		held: "gemma-4",
		active: 3,
		query: "",
		queryChanged: true,
		steered: true,
	});
	assert.equal(
		typed.retargeted,
		null,
		"a narrowed list is not a row that went missing",
	);
	assert.equal(typed.steered, false, "the placement is the dialog's again");
	assert.equal(
		typed.index,
		1,
		"with no query the placement is the current model's row, as it has always been",
	);

	const filtered = pickerPlacement({
		options: rows,
		held: null,
		active: 99,
		query: "claude",
		queryChanged: true,
		steered: false,
	});
	assert.equal(
		filtered.index,
		rows.length - 1,
		"with a query typed it clamps rather than jumping to the current model",
	);

	const empty = pickerPlacement({
		options: [],
		held: "claude-opus-5",
		active: 4,
		query: "zzz",
		queryChanged: true,
		steered: true,
	});
	assert.deepEqual(empty, {
		index: 0,
		held: null,
		retargeted: null,
		steered: false,
	});
});

/* ----------------------------------------------------------- the body */

test("a partial listing failure keeps the list and only adds a note", () => {
	const rows = { models: [{ provider: "anthropic", model_id: "x" }] };
	const partial = catalogueListing(
		{
			...rows,
			source: "initial",
			errors: { openrouter: "no credential", zai: "timeout" },
			credentials_known: true,
		},
		{ isError: false, error: null },
		String,
		// The drawn document is the registry's: a partial failure leaves every row
		// in place, and the picker drew what the live query answered with.
		false,
	);
	assert.equal(
		partial.loadError,
		null,
		"a provider that failed is not a listing that failed — the rows are still there (D4)",
	);
	/*
	 * The note is the COUNT and the ids are the tooltip (D16, UX nit): the
	 * operator's own catalogue produced 21 of them, three wrapped lines at the top
	 * of the dialog before any row was reachable. Both halves are asserted,
	 * because a count with nowhere to put the names would be the same
	 * information deleted rather than moved.
	 */
	assert.match(partial.notice ?? "", /\(2\)/);
	assert.doesNotMatch(
		partial.notice ?? "",
		/openrouter/,
		"the ids are not the sentence any more",
	);
	assert.equal(partial.noticeDetail, "openrouter, zai");

	const clean = catalogueListing(
		{ ...rows, source: "initial", errors: {}, credentials_known: true },
		{ isError: false, error: null },
		String,
		false,
	);
	assert.deepEqual(clean, {
		loadError: null,
		notice: null,
		noticeDetail: null,
	});

	const total = catalogueListing(
		undefined,
		{
			isError: true,
			error: new Error("the transport refused it"),
		},
		(error) => (error instanceof Error ? error.message : String(error)),
		true,
	);
	assert.match(total.loadError ?? "", /transport refused/);
	assert.equal(total.notice, null);

	assert.deepEqual(failedProviders({ errors: { a: "x" } }), ["a"]);
	assert.deepEqual(failedProviders(undefined), []);
});

test("a failed read with rows in hand is a note, not a wall of error text", () => {
	/*
	 * Review round 1, R1-1 (UX U3 is the same defect read from the user's side),
	 * executed over the SHIPPED rule rather than pinned as source text: the
	 * automatic listing made a read the user never asked for capable of destroying
	 * the list they already had.
	 *
	 * WHY THE LIBRARY DOES NOT SAVE IT, which is what makes this rule load-bearing:
	 * `placeholderData: keepPreviousData` carries the previous key's rows only while
	 * the new key is PENDING — a query that settles as `error` has no data at all —
	 * so an errored live read reaches the picker with `data: undefined`, the old
	 * `isError` branch returned `loadError`, and the host draws `loadError` IN
	 * PLACE of the list. The caller therefore hands this the document to DRAW: the
	 * live answer when there is one, the registry's own when there is not.
	 */
	const stringify = (error) =>
		error instanceof Error ? error.message : String(error);
	const failed = {
		isError: true,
		error: new Error("the transport refused it"),
	};

	const withRows = catalogueListing(
		{
			models: [{ provider: "anthropic", model_id: "claude-opus-5" }],
			source: "initial",
			errors: {},
			credentials_known: true,
		},
		failed,
		stringify,
		// This document is the shipped registry's: the live read had no data of its
		// own, which is the state the clause below is true in (round 2, R2-1).
		true,
	);
	assert.equal(
		withRows.loadError,
		null,
		"rows in hand are what the user reads, whatever the read did",
	);
	assert.equal(withRows.notice, providerListingNotice(true));
	assert.equal(
		withRows.notice,
		"The provider listing failed. The rows below are the shipped models; Refresh\u00a0from\u00a0providers tries again.",
		"and the sentence the user reads is pinned here, `\u00a0` and all",
	);
	assert.match(
		withRows.notice ?? "",
		/Refresh\u00a0from\u00a0providers/,
		"the quoted phrase is one UNBREAKABLE token, so the control's own label cannot wrap across a line at the note's line length (design D6): the round-1 note broke between `from` and `providers`",
	);
	assert.equal(
		withRows.noticeDetail,
		"the transport refused it",
		"the failure's own sentence travels in the note's detail, beside the note",
	);

	/*
	 * And the state the first version got WRONG (round 2, code review R2-1): a
	 * SAME-KEY refetch failure keeps react-query's previous `data`, so the document
	 * the picker draws is the provider's own listing. Saying "the rows below are
	 * the shipped models" over provider rows is a claim the user can check by
	 * looking at the selectors they came to search.
	 */
	const liveRows = catalogueListing(
		{
			models: [{ provider: "anthropic", model_id: "claude-opus-5-5" }],
			source: "live",
			errors: {},
			credentials_known: true,
		},
		failed,
		stringify,
		false,
	);
	assert.equal(liveRows.notice, providerListingNotice(false));
	assert.match(
		liveRows.notice ?? "",
		/the last listing that answered/,
		"a failed refetch says what the rows ARE - the previous answer - instead of claiming they are the registry's",
	);
	assert.doesNotMatch(
		liveRows.notice ?? "",
		/the shipped models/,
		"and the false clause is gone from the sentence rather than softened",
	);

	/*
	 * And the other half, which is the state this branch was written for: a read
	 * with nothing behind it still IS the body. Asserted because a rule that turned
	 * every failure into a note would hide a first-load failure behind an empty
	 * list — the note is drawn above the body, so with no rows it would say nothing
	 * at all.
	 */
	const nothing = catalogueListing(undefined, failed, stringify, true);
	assert.equal(nothing.notice, null);
	assert.match(nothing.loadError ?? "", /transport refused/);

	const emptyRows = catalogueListing(
		{ models: [], source: "initial", errors: {}, credentials_known: true },
		failed,
		stringify,
		true,
	);
	assert.equal(emptyRows.notice, null);
	assert.match(emptyRows.loadError ?? "", /transport refused/);
});

test("the reveal's failed read draws the document the user was looking at", () => {
	/*
	 * Agent review round 2, M1 and M2, EXECUTED rather than pinned: M2's point
	 * was that the failed-reveal semantics were covered by a regex over source
	 * text, which a refactor can keep while breaking the meaning. The two facts
	 * that matter are which document is drawn and which sentence the note
	 * prints, and both now come from `drawnCatalogue` — the function the picker
	 * itself draws through — so this drives it in each state that can reach it.
	 */
	const stringify = (error) =>
		error instanceof Error ? error.message : String(error);
	const registryUsable = {
		models: [{ provider: "anthropic", model_id: "claude-opus-5" }],
		source: "initial",
		errors: {},
		credentials_known: true,
	};
	const liveUsable = {
		...registryUsable,
		source: "live",
		models: [{ provider: "anthropic", model_id: "claude-opus-5-5" }],
	};
	const failedReveal = {
		isError: true,
		error: new Error("the reveal failed"),
	};
	/*
	 * THE M1 CASE: after the automatic promotion the user was looking at the
	 * LIVE answer, so that is the document a failed reveal must keep — held
	 * from the registry key instead, the picker drew shipped models under a
	 * sentence about "the last listing that answered".
	 */
	const heldLive = drawnCatalogue({
		catalogue: undefined,
		registry: undefined,
		usable: liveUsable,
		registryUsable,
		showAll: true,
	});
	assert.equal(heldLive.document, liveUsable);
	assert.equal(heldLive.drawnFromRegistry, false);
	assert.match(
		catalogueListing(
			heldLive.document,
			failedReveal,
			stringify,
			heldLive.drawnFromRegistry,
		).notice ?? "",
		/the last listing that answered/,
	);
	/*
	 * And the hole the old fallback left behind: when the live answer never
	 * landed (a failed provider listing — the `live-listing-failed` frame), the
	 * registry twin stands in, and the note must say what those rows ARE —
	 * shipped models — rather than call them an answer that never came.
	 */
	const heldRegistry = drawnCatalogue({
		catalogue: undefined,
		registry: undefined,
		usable: undefined,
		registryUsable,
		showAll: true,
	});
	assert.equal(heldRegistry.document, registryUsable);
	assert.equal(heldRegistry.drawnFromRegistry, true);
	assert.match(
		catalogueListing(
			heldRegistry.document,
			failedReveal,
			stringify,
			heldRegistry.drawnFromRegistry,
		).notice ?? "",
		/the shipped models/,
	);
	/*
	 * The ordinary precedence, unchanged: the live answer wins; the current
	 * scope's registry stands in for a pre-reveal live failure (round 2, code
	 * review R2-1) and is NAMED as the registry; and a held document is only
	 * ever consulted while the wider list is shown.
	 */
	assert.equal(
		drawnCatalogue({
			catalogue: liveUsable,
			registry: registryUsable,
			usable: liveUsable,
			registryUsable,
			showAll: true,
		}).document,
		liveUsable,
	);
	const preReveal = drawnCatalogue({
		catalogue: undefined,
		registry: registryUsable,
		usable: undefined,
		registryUsable: undefined,
		showAll: false,
	});
	assert.equal(preReveal.document, registryUsable);
	assert.equal(preReveal.drawnFromRegistry, true);
	const defaultView = drawnCatalogue({
		catalogue: liveUsable,
		registry: undefined,
		usable: liveUsable,
		registryUsable,
		showAll: false,
	});
	assert.equal(defaultView.document, liveUsable);
	assert.equal(
		defaultView.drawnFromRegistry,
		false,
		"a live document is never called the shipped models",
	);
});

test("the body's four states are ordered, and a note is not one of them", () => {
	assert.equal(
		pickerBodyKind({ loading: true, loadError: "x", rowCount: 3 }),
		"loading",
	);
	assert.equal(
		pickerBodyKind({ loading: false, loadError: "x", rowCount: 3 }),
		"error",
	);
	assert.equal(
		pickerBodyKind({ loading: false, loadError: null, rowCount: 0 }),
		"empty",
	);
	// The 1450-row case the audit measured: rows present, one provider failed.
	assert.equal(
		pickerBodyKind({ loading: false, loadError: null, rowCount: 1450 }),
		"list",
	);
});

/* ------------------------------------------------------- the scope union */

const scopeRow = (over = {}) => ({
	provider: "anthropic",
	model_id: "claude-opus-5",
	selector: "anthropic/claude-opus-5",
	label: "Claude Opus 5",
	connected: true,
	aggregated: false,
	context_window: 200_000,
	input_price: 3,
	output_price: 15,
	default_context_window: null,
	max_context_window: null,
	...over,
});

test("the usable scope keeps connected rows and the current row, and derives no count", () => {
	/*
	 * THE FALLBACK, on the shipped rule: an old backend answers `usable` with
	 * everything and no `scope`, so the CLIENT filters. Two things must hold at
	 * once — the filter runs on `connected`, and the current row survives it
	 * whatever its state (the backend's own `picker_rows(usable, current)`
	 * exemption, mirrored) — and a third is why `hidden` must stay null: the
	 * count only ever comes off the wire, because a client-derived number would
	 * be a mirror of an access predicate rather than the predicate.
	 */
	const rows = [
		scopeRow(),
		scopeRow({
			provider: "zai",
			model_id: "glm-5.2",
			selector: "zai/glm-5.2",
			connected: false,
		}),
		scopeRow({
			provider: "openrouter",
			model_id: "x-ai/grok-4.7",
			selector: "openrouter/x-ai/grok-4.7",
			connected: false,
		}),
	];
	const doc = {
		models: rows,
		source: "initial",
		errors: {},
		credentials_known: true,
	};
	const scoped = scopeCatalogue(doc, "usable", "openrouter/x-ai/grok-4.7");
	assert.deepEqual(
		scoped.rows.map((row) => row.selector),
		["anthropic/claude-opus-5", "openrouter/x-ai/grok-4.7"],
		"connected rows stay and the current row is kept whatever its auth state",
	);
	assert.equal(
		scoped.hidden,
		null,
		"no count is derived from a client-side filter",
	);
	assert.equal(
		scoped.removed,
		1,
		"the rows the client dropped are counted, for the control's own visibility",
	);

	const all = scopeCatalogue(doc, "all", null);
	assert.equal(all.rows.length, 3);
	assert.equal(all.removed, 0);
});

test("an unreadable store is never filtered, and a wire usable answer is taken as it stands", () => {
	/*
	 * `credentials_known === false` is "show everything rather than claim the
	 * user owns no models" carried into the scope: the flag's own contract.
	 */
	const rows = [
		scopeRow(),
		scopeRow({
			provider: "zai",
			model_id: "glm-5.2",
			selector: "zai/glm-5.2",
			connected: false,
		}),
	];
	const unknownStore = scopeCatalogue(
		{ models: rows, source: "initial", errors: {}, credentials_known: false },
		"usable",
		null,
	);
	assert.equal(unknownStore.rows.length, 2);
	assert.equal(unknownStore.hidden, null);

	/*
	 * A WIRE `usable` answer is trusted as it stands — including the current row
	 * the server kept, which a client filter would have to second-guess — and
	 * `hidden` is the number the control prints.
	 */
	const wire = scopeCatalogue(
		{
			models: [rows[0]],
			source: "live",
			errors: {},
			credentials_known: true,
			scope: "usable",
			hidden: 3,
		},
		"usable",
		null,
	);
	assert.equal(wire.rows.length, 1);
	assert.equal(wire.hidden, 3);
	assert.equal(wire.removed, 0);

	/*
	 * And the inverse reading stays the same: a request for `all` against any
	 * document is served whole — the wider view never filters.
	 */
	const requestedAll = scopeCatalogue(
		{ models: rows, source: "initial", errors: {}, credentials_known: false },
		"all",
		null,
	);
	assert.equal(requestedAll.rows.length, 2);
});

/* --------------------------------------------- the shared auth rule (round 1) */

test("one auth predicate and one selector spelling, for every reader (R1-5)", () => {
	/*
	 * R1-5: the scope filter and the row map kept separate copies, one tier
	 * apart, so a row carrying `value` without `selector` was spelled two ways
	 * by two halves of the same feature. Both now come from this module, and
	 * the predicate that decides the group, the caveat and the pick is one
	 * function the callers share.
	 */
	assert.equal(rowAuthOf({ connected: true }, true), "runnable");
	assert.equal(rowAuthOf({ connected: false }, true), "needs-sign-in");
	assert.equal(
		rowAuthOf({ connected: true }, false),
		"unknown",
		"an unreadable store is not a claim about auth",
	);

	assert.equal(
		catalogueSelectorOf({
			selector: "anthropic/claude-opus-5",
			provider: "x",
			model_id: "y",
		}),
		"anthropic/claude-opus-5",
	);
	assert.equal(
		catalogueSelectorOf({ value: "zai/glm-5.2", provider: "x", model_id: "y" }),
		"zai/glm-5.2",
		"the tier the row map carried is part of the one spelling now",
	);
	assert.equal(
		catalogueSelectorOf({ provider: "x", model_id: "y" }),
		"x/y",
		"an older backend may omit the field; the parts still name the row",
	);
});

test("the inline list's connect rule reads the row's own connected (U2)", () => {
	/*
	 * U2: the composer's inline `/model` list switched onto a row it labelled
	 * as needing a sign-in, while the same row picked from the dialog opened
	 * Connect. The composer's half reads `connected` from the entities route,
	 * where an explicit false is the claim and an absent field is silence.
	 */
	const rows = [
		{ value: "zai/glm-5.2", connected: false },
		{ value: "openai/gpt-5", connected: true },
		{ value: "anthropic/claude-opus-5" },
	];
	assert.equal(
		connectProviderForSelector(rows, "zai/glm-5.2"),
		"zai",
		"a needs-sign-in submission becomes the Connect gesture for its provider",
	);
	assert.equal(connectProviderForSelector(rows, "openai/gpt-5"), null);
	assert.equal(
		connectProviderForSelector(rows, "anthropic/claude-opus-5"),
		null,
		"an absent connected is not a claim about auth on this route",
	);
	assert.equal(
		connectProviderForSelector(rows, "mistral/magistral-medium"),
		null,
		"a selector the list does not hold is not intercepted",
	);
});

/* -------------------------------------------------- naming and wiring */

test("a spec with an empty half names nothing", () => {
	// D9: `This session runs /.` came from interpolating a half-empty spec.
	assert.equal(modelSelector({ provider: "", model_id: "gpt-5" }), null);
	assert.equal(modelSelector({ provider: "anthropic", model_id: "" }), null);
	assert.equal(modelSelector(null), null);
	assert.equal(modelSelector(undefined), null);
	assert.equal(
		modelSelector({ provider: "anthropic", model_id: "claude-opus-5" }),
		"anthropic/claude-opus-5",
	);
});

test("the adapter wires the decisions the tests above pin", () => {
	const picker = source("features/chat/pickers/destination-pickers.tsx");

	// D4: the partial note goes to `notice`, and only the query's own failure to
	// `loadError`. Both halves are asserted because the defect was passing the
	// note to the wrong prop while both props looked correct in isolation. The
	// ids travel beside it in `noticeDetail`, which is the tooltip (D16).
	assert.match(picker, /const listing = catalogueListing\(/);
	assert.match(picker, /notice=\{listing\.notice\}/);
	assert.match(picker, /noticeDetail=\{listing\.noticeDetail\}/);
	assert.match(picker, /loadError=\{listing\.loadError\}/);

	// U4: the live re-list must not blank the list it is refreshing.
	assert.match(picker, /placeholderData: keepPreviousData/);
	assert.match(
		picker,
		/import \{[\s\S]*keepPreviousData[\s\S]*\} from "@tanstack\/react-query"/,
	);

	// D8: a pending live fetch gets a pending label, and the label that says so
	// is the one this file's own copy assertion can see.
	assert.match(picker, /destination_pickers\.refreshing/);
	assert.match(picker, /destination_pickers\.checking/);
	assert.equal(t(`${PICKER_COPY}.refreshing`), "Refreshing…");
	assert.equal(t(`${PICKER_COPY}.checking`), "Checking…");

	/*
	 * D13: the settled control must still DO something. `Live list` looked like an
	 * enabled button and `setLive(true)` on an already-live picker changed nothing
	 * and said nothing, so the label states a verb and the click re-lists.
	 */
	assert.match(picker, /catalogue\.refetch\(\)/);
	assert.match(picker, /destination_pickers\.refresh_from_providers/);
	assert.equal(
		t(`${PICKER_COPY}.refresh_from_providers`),
		"Refresh from providers",
	);
	assert.doesNotMatch(
		picker,
		/"Live list"/,
		"a settled label that names a fact rather than an action is what D13 filed",
	);

	/*
	 * D7/U9, superseded by the fixed-label persist control (round 2: the label
	 * names the current model as the default, with a compact narrow-width
	 * wording and an explanation naming the applied model). A landed save's
	 * receipt is still stated in the result strip by the row's display name.
	 */
	assert.match(picker, /models\.set_current_default/);
	assert.equal(
		t("ui.chat.pickers.models.set_current_default"),
		"Also set the current model as default for new sessions",
	);
	assert.match(picker, /models\.set_default_compact/);
	assert.equal(
		t("ui.chat.pickers.models.set_default_compact"),
		"Set default for new sessions",
	);
	assert.match(picker, /models\.default_explanation/);
	assert.equal(
		t("ui.chat.pickers.models.default_explanation", { model: "Claude Opus" }),
		"Sets Claude Opus as the default now. While checked, new picks also update the default.",
	);
	assert.doesNotMatch(
		picker,
		/destination_pickers\.picks_here_also_set_the_default_for_new_sessions/,
		"the ticked label no longer swaps wording",
	);
	assert.match(
		picker,
		/destination_pickers\.default_for_new_sessions",\s*\{ modelname: modelName\(selector\) \}/,
	);
	assert.equal(
		t(`${PICKER_COPY}.default_for_new_sessions`, {
			modelname: "Claude Opus",
		}),
		"Default for new sessions: Claude Opus",
	);

	/*
	 * D14: the in-flight copy names the change. Asserted on the props the adapter
	 * passes, because the words live in the host's defaults for every other
	 * destination.
	 *
	 * A DRAFT's engine is a RESOLUTION rather than a switch — nothing is running
	 * yet — so the sentence may not promise a switch that has not happened. Both
	 * halves are asserted, so neither can drift into the other's meaning.
	 */
	/*
	 * A third, session-only state: a default save that is not a switch says so
	 * rather than "Switching the model…" (PR #1108 UX round 1, U3). The switch
	 * copy is still the one shown while the owner command is in flight.
	 */
	assert.match(
		picker,
		/busyText=\{\s*draft\s*\?\s*t\("ui\.chat\.pickers\.destination_pickers\.resolving_the_model"\)\s*:\s*command\.busy\s*\?\s*t\("ui\.chat\.pickers\.destination_pickers\.switching_the_model"\)\s*:\s*t\("ui\.chat\.pickers\.destination_pickers\.saving_the_default"\)\s*\}/,
	);
	assert.match(
		picker,
		/busyLabel=\{\s*draft\s*\?\s*t\("ui\.chat\.pickers\.destination_pickers\.resolving_the_model24577b"\)\s*:\s*command\.busy\s*\?\s*t\("ui\.chat\.pickers\.destination_pickers\.switching_the_model8e7138"\)\s*:\s*t\("ui\.chat\.pickers\.destination_pickers\.saving_the_default9573f2"\)\s*\}/,
	);
	for (const [key, copy] of Object.entries({
		resolving_the_model: "Resolving the model…",
		switching_the_model: "Switching the model…",
		saving_the_default: "Saving the default…",
		resolving_the_model24577b: "Resolving the model",
		switching_the_model8e7138: "Switching the model",
		saving_the_default9573f2: "Saving the default",
	})) {
		assert.equal(t(`${PICKER_COPY}.${key}`), copy);
	}

	/*
	 * UX U1's invariant has two halves, and this is the second: a CLICK moves the
	 * keyboard's row to the row it clicked. Without it the one row still marked as
	 * "selected" was one the user never chose, for the whole wait.
	 */
	assert.match(
		source("features/chat/pickers/picker-host.tsx"),
		/setActive\(index\);\n\t\tvoid pickRef\.current\(option\)/,
	);

	/*
	 * A NEEDS-SIGN-IN ROW STARTS CONNECT — one gesture, superseding QA Q1's
	 * after-the-fact caveat. The caveat flow switched the session onto a model
	 * it could not run and then warned about it, which left the session pinned
	 * to a model that refuses every turn; the design's rule (mirroring the TUI,
	 * where Enter on such a row runs `/login`) makes the pick itself the Connect
	 * gesture, with the model untouched.
	 *
	 * Pinned as source text on the decisions, this file's discipline for
	 * `destination-pickers.tsx` (it imports MUI, so the module is read rather
	 * than executed): the guard reads the row's own auth state, the action is
	 * the shared connect store, and the pick RETURNS rather than switching.
	 */
	assert.match(picker, /if \(rowAuth\.get\(value\) === "needs-sign-in"\)/);
	assert.match(
		picker,
		/useConnectProviderStore[\s\S]{0,80}?\.openConnect\(\{ providerId: provider \}\)[\s\S]{0,40}?return;/,
		"the connect gesture ends the pick without touching the model",
	);
	assert.doesNotMatch(
		picker,
		/SIGN_IN_CAVEAT/,
		"the after-the-fact caveat cannot come back beside the connect gesture that replaced it",
	);

	// QA Q2: the in-force check mark follows the receipt, not the next owner
	// frame, and is dropped once the authoritative selector agrees.
	assert.match(picker, /pickedCurrent/);
});

test("the round-1 remediation's decisions are pinned where they live", () => {
	/*
	 * One pin per decision a later edit could quietly revert, each read from
	 * the file that owns it (this file's discipline for MUI-importing modules:
	 * read, do not execute).
	 */
	const picker = source("features/chat/pickers/destination-pickers.tsx");
	const host = source("features/chat/pickers/picker-host.tsx");
	const composer = source("shared/components/composer/message-input.tsx");
	const dialog = source("features/providers/connect-provider-dialog.tsx");

	// D1: the catalogue's ICU plural owns the one/other grammar.
	assert.match(
		picker,
		/show_all_supported_models_sign_in",\s*\{ scopecount: scopeCount \}/,
	);
	assert.equal(
		t(`${PICKER_COPY}.show_all_supported_models_sign_in`, { scopecount: 1 }),
		"Show all supported models (1 needs sign-in)",
	);
	assert.equal(
		t(`${PICKER_COPY}.show_all_supported_models_sign_in`, { scopecount: 2 }),
		"Show all supported models (2 need sign-in)",
	);
	// D3: the dead end names the cause, and the CTA below says the same thing.
	assert.match(picker, /destination_pickers\.no_models_are_signed_in_yet/);
	assert.equal(
		t(`${PICKER_COPY}.no_models_are_signed_in_yet`),
		"No models are signed in yet.",
	);
	// D5/U3: one vocabulary for the withheld state on this surface — the row's
	// caveat comes off the shared auth answer and says `needs sign-in`. The
	// catalogue key is authored to follow a provider slug (`", needs sign-in"`),
	// and provider sections no longer print that slug, so the caveat trims the
	// leading separator rather than editing catalogue copy.
	assert.match(
		picker,
		/const needsSignIn = rowAuthOf\(row, known\) === "needs-sign-in";/,
	);
	assert.match(
		picker,
		/const signInCaveat = \(\) =>\s*t\("ui\.chat\.pickers\.destination_pickers\.needs_sign_in"\)\.replace\(\s*\/\^\[,\\s\]\+\/,\s*"",?\s*\);/,
	);
	assert.equal(t(`${PICKER_COPY}.needs_sign_in`), ", needs sign-in");
	assert.doesNotMatch(
		picker,
		/known && !row\.connected \? ", no credential"/,
		"the old caveat expression cannot come back beside the shared one",
	);
	// R1-2: the reveal's failed read degrades to the rows the dialog had —
	// re-pointed in the close-out round, because selection and provenance now
	// come from `drawnCatalogue`, their one home (agent review round 2, M1/M2),
	// and the executed half lives in its own test above.
	assert.match(
		picker,
		/const drawn = drawnCatalogue\(\{\s*\n\s*catalogue: catalogue\.data,/,
	);
	assert.match(picker, /drawn\.drawnFromRegistry,/);
	// R1-3: the count's own document stays observable while the wider list is
	// shown — the LIVE entry (M4: the same source the printed number came from).
	assert.match(
		picker,
		/queryKey: \[\.\.\.desktopKeys\.catalogue, live, "usable"\]/,
	);
	assert.match(picker, /enabled: showAll/);
	// D2/Q-1: the option carries what a pick does, read off the one auth answer
	// (`needsSignIn` is `rowAuthOf(row, known) === "needs-sign-in"`, pinned above).
	assert.match(
		picker,
		/action: needsSignIn\s*\?\s*\{ kind: "connect" as const, provider: row\.provider \}/,
	);

	// Q-1: a connect pick is never marked, so no spinner can hang on it.
	assert.match(host, /if \(option\.action\?\.kind !== "connect"\)/);
	// D2: the footer reads the same action the pick does.
	assert.match(host, /activeOption\?\.action\?\.kind === "connect"/);
	assert.match(
		host,
		/ui\.chat\.pickers\.picker_host\.arrows_move_enter_connects_esc_closes/,
	);
	assert.equal(
		t("ui.chat.pickers.picker_host.arrows_move_enter_connects_esc_closes", {
			activeconnectprovider: "Anthropic",
		}),
		"Arrows move · Enter connects Anthropic · Esc closes",
	);

	// U2: the inline submission routes through the same rule, before the run.
	assert.match(composer, /connectProviderForSelector/);
	assert.match(composer, /destination === "session\.model"/);
	// R1-6: the band yields to the connector's own callout.
	assert.match(composer, /bandYieldsToRadientIssue/);

	// U1: focus returns to where the Connect started.
	assert.match(dialog, /onCloseAutoFocus/);
	assert.match(dialog, /opener\.current/);
});

test("the close-out round's decisions are pinned where they live", () => {
	/*
	 * Same discipline as the round-1 pin above: one pin per decision a later
	 * edit could quietly revert, read from the file that owns it.
	 */
	const picker = source("features/chat/pickers/destination-pickers.tsx");
	const composer = source("shared/components/composer/message-input.tsx");
	const slash = source("features/chat/components/slash-commands.tsx");

	// M1: the held document is the LIVE usable entry — the answer the user was
	// looking at — with the registry read enabled only to fill the hole where
	// that never landed (M4: the count's observer reads the same source the
	// printed number came from).
	assert.match(
		picker,
		/queryKey: \[\.\.\.desktopKeys\.catalogue, live, "usable"\]/,
	);
	assert.match(
		picker,
		/enabled: showAll && usableDocument\.data === undefined/,
	);
	assert.match(picker, /live,\s*\n\s*scope: "usable",/);
	assert.match(picker, /const catalogueDocument = drawn\.document;/);

	// D7: the band yields only where the callout OWNS the sign-in (its own
	// `Sign in`/`Retry`, or a flow in flight), not for refusals or
	// `input-required`, where the band's `Switch model` is the only one there is.
	assert.match(composer, /radientCalloutOwnsTheSignIn\(radientIssue\.issue\)/);
	assert.doesNotMatch(
		composer,
		/bandYieldsToRadientIssue\(\s*\n?\s*modelAccess,\s*\n?\s*radientIssue\.issue\.kind !== "hidden"/,
		"the all-kinds yield cannot come back",
	);

	// U4: the inline footer's connect sentence reads the same resolver the
	// submission's interception does, over the same table.
	assert.match(
		slash,
		/connectProviderForSelector\(\s*state\.argumentList\.rows, activeArgument\.value\)/,
	);
	assert.match(slash, /connect: activeConnectProvider,/);
});

test("the picker lists the providers by itself, on the backend's cadence", () => {
	/*
	 * The operator's report: after signing in to Anthropic, a model their own
	 * `/v1/models` answers with — `Opus 5.5`, where the shipped registry stops at
	 * `claude-opus-5` — was not in the picker, and appeared only if the user
	 * pressed "Refresh from providers" on the chance that it would help.
	 *
	 * WIRING, pinned as source text, which is this file's discipline for the parts
	 * a bundle cannot reach: `destination-pickers.tsx` imports MUI, so the module
	 * is read rather than executed. What is asserted here is the four decisions the
	 * behaviour is made of, each of which can be reverted on its own:
	 *
	 *   1. the promotion to the live listing is AUTOMATIC (a mount effect), and it
	 *      starts from the registry's own document - `useState(false)` then a
	 *      promotion, never `useState(true)`, because the 2.33 s live re-list has
	 *      to run behind rows rather than in front of a spinner;
	 *   2. the query key is the SHARED prefix (`desktopKeys.catalogue`) plus the
	 *      flag, which is what makes one invalidation at a credential change drop
	 *      both documents;
	 *   3. the cadence is the backend's own number, not a second one;
	 *   4. the listing label stays gated on `live`, so the registry paint is never
	 *      labelled as a listing at all (design D8), and the label distinguishes the
	 *      AUTOMATIC pass from the user's own click (design D2, UX U4);
	 *   5. the refresh control is a compact ghost icon button with a CONSTANT
	 *      accessible name (never the checking/refreshing label) whose spinner
	 *      states the read in flight and whose `title` carries the
	 *      checking/refreshing distinction - which removes the width-reserved
	 *      label slot and the label-swap reflow it existed to hide (design D1);
	 *   6. a live read that fails still draws the REGISTRY document it fell back to,
	 *      rather than a wall of error text where the rows were (review round 1, R1-1).
	 */
	const picker = source("features/chat/pickers/destination-pickers.tsx");

	assert.match(
		picker,
		/const \[live, setLive\] = useState\(false\)/,
		"the picker still OPENS on the registry document: promoting the query's initial state to `live` would put the spinner where the rows belong",
	);
	assert.match(
		picker,
		/const catalogueSettled = catalogue\.isFetched;[\s\S]{0,120}?useEffect\(\(\) => \{\s*if \(catalogueSettled\) setLive\(true\);\s*\}, \[catalogueSettled\]\)/,
		"the live listing starts on its own, and it starts AFTER the registry read settles - promoting on mount replaced the painted rows with a spinner, because `keepPreviousData` can only carry data that already exists",
	);
	assert.match(
		picker,
		/queryKey: \[\.\.\.desktopKeys\.catalogue, live, scope\]/,
		"one key prefix, so `invalidateQueries({queryKey: desktopKeys.catalogue})` drops the registry document, the live one and both scopes together",
	);
	assert.match(
		picker,
		/export const PICKER_CADENCE_MS = 15 \* 60_000;/,
		"the cadence is the backend's `PICKER_TTL_S`, written once",
	);
	assert.match(
		picker,
		/refetchInterval: live \? PICKER_CADENCE_MS : false/,
		"only the live key polls: the registry answer cannot change while the dialog is open",
	);
	assert.match(
		picker,
		/const refreshing = live && catalogue\.isFetching;/,
		"only a live fetch may claim that a listing is running (design D8)",
	);
	assert.match(
		picker,
		/const refreshingLabel = asked\s*\?\s*t\("ui\.chat\.pickers\.destination_pickers\.refreshing"\)\s*:\s*t\("ui\.chat\.pickers\.destination_pickers\.checking"\)/,
		"the automatic pass and the user's own click use distinct keyed messages, because a control nobody pressed must not borrow the word the click produces (design D2, UX U4)",
	);
	assert.equal(t(`${PICKER_COPY}.refreshing`), "Refreshing…");
	assert.equal(
		t(`${PICKER_COPY}.checking`),
		"Checking…",
		"and the automatic label fits INSIDE the reserved width (design D1)",
	);
	assert.match(
		picker,
		/aria-label=\{\s*t\(\s*"ui\.chat\.pickers\.destination_pickers\.refresh_from_providers",?\s*\)\s*\}/,
		"the refresh button keeps one constant accessible name",
	);
	assert.match(
		picker,
		/title=\{\s*refreshing\s*\?\s*refreshingLabel\s*:\s*t\(\s*"ui\.chat\.pickers\.destination_pickers\.refresh_from_providers",?\s*\)\s*\}/,
		"the tooltip carries the checking/refreshing distinction the button label used to print",
	);
	assert.doesNotMatch(
		picker,
		/min-w-\[172px\]/,
		"the width-reserved tonal refresh slot is gone: an icon button has no label swap to absorb",
	);
	assert.match(
		picker,
		/const catalogueDocument = drawn\.document;/,
		"the picker draws what `drawnCatalogue` selected — the live answer, the registry's own document, the held live-usable document, then its registry twin — which is what keeps painted rows through a failed read (round 1 R1-1/R1-2; re-pointed in the close-out round, M1)",
	);
});

/*
 * A window focus is not an ask, executed rather than pinned.
 *
 * The operator's report — "it asks too often and gets itself rate limited" — is
 * sharpest on this ONE key, because `staleTime: 0` on the live document means an
 * inherited `refetchOnWindowFocus: true` turns every alt-tab back into a real
 * provider listing request per signed-in provider. So the policy is asserted
 * twice, and the two halves answer different questions:
 *
 *   - the WIRING (which options the query ships) as source text, this file's
 *     discipline for destination-pickers.tsx: it imports MUI, so the module is
 *     read rather than executed and its inline query object cannot be imported;
 *   - the BEHAVIOUR (does that policy actually stop the read) by running the
 *     shipped pair through a real query cache and a real focus event. The
 *     harness can express this honestly because query-core's own focus channel
 *     is `focusManager`, and `QueryClient.mount()` — what `QueryClientProvider`
 *     does on mount — is what wires it to the cache. No DOM event is dispatched
 *     and no timer is raced: the same code path the app runs.
 *
 * What it does NOT prove: that the picker's renderer-level component uses the
 * spread in the position pinned below (that is the source half), and anything
 * about the SIDEBAR's own session-catalogue focus refetch
 * (`chat-sidebar.tsx`), which is a different read and a deliberate one — a local
 * sessions list whose comment says focus "is the one moment a stale catalogue is
 * about to be looked at". This change does not touch it. NOR does it prove that a
 * real macOS app switch DELIVERS the hidden-to-visible transition being opted out
 * of (QA round 1, Q1): the channel is query-core's focus manager, which
 * `QueryClientProvider` wires to the window's `visibilitychange` on mount, and both
 * rigs in this repository that need the transition drive it synthetically. Given
 * the transition, the counts above hold; if the packaged app never delivers it, the
 * options are INERT rather than wrong, because the change can only remove reads.
 */
test("a focus change does not re-list the live catalogue the picker is showing", async () => {
	const picker = source("features/chat/pickers/destination-pickers.tsx");
	/*
	 * The catalogue query's own object, from its key to its interval. Sliced
	 * rather than searched file-wide, because `SNAPSHOT_READ_OPTIONS` is spread by
	 * three other reads — a file-wide `includes` would pass on any of them.
	 */
	const query = picker.slice(
		picker.indexOf("const catalogue = useQuery({"),
		picker.indexOf("refetchInterval: live ? PICKER_CADENCE_MS : false,"),
	);
	assert.ok(
		query.length > 0,
		"the catalogue query is still one object literal",
	);
	assert.ok(
		query.includes("...SNAPSHOT_READ_OPTIONS"),
		"the live catalogue read opts out of the app's focus refetch through the shared policy object, not through a second copy of the rule",
	);
	assert.ok(
		query.includes("refetchOnReconnect: false"),
		"and states the reconnect half beside it, so a change to the app default cannot re-arm a provider re-list on this key by accident",
	);
	assert.match(
		query,
		/staleTime: live \? 0 : 60_000/,
		"the live key stays immediately stale on purpose: the user's own ask (the refresh control, which calls `refetch`) has to read NOW, which is exactly why the unasked focus read had to be switched off",
	);

	const { defaultQueryOptions, SNAPSHOT_READ_OPTIONS } = await bundleInto(
		"query-client-policy",
		`export { defaultQueryOptions, SNAPSHOT_READ_OPTIONS } from "./src/renderer/src/shared/api/query-client";`,
	);
	assert.equal(SNAPSHOT_READ_OPTIONS.refetchOnWindowFocus, false);
	assert.equal(
		defaultQueryOptions.queries.refetchOnWindowFocus,
		true,
		"the app default this opts out of; if it ever flips, the control below stops being a control",
	);
	assert.equal(defaultQueryOptions.queries.refetchOnReconnect, false);

	const { QueryClient, QueryObserver, focusManager } = await import(
		"@tanstack/react-query"
	);

	/**
	 * One open of a catalogue-shaped read, then a real blur-and-focus cycle.
	 *
	 * `staleTime: 0` and `mount()` are the picker's key and the provider's own
	 * behaviour respectively; everything else comes from the shipped defaults, so
	 * the only variable between the two calls below is the option under test.
	 */
	const readsAcrossAFocusCycle = async (label, options) => {
		let reads = 0;
		const client = new QueryClient({ defaultOptions: defaultQueryOptions });
		client.mount();
		const observer = new QueryObserver(client, {
			queryKey: ["focus-cycle", label],
			staleTime: 0,
			...options,
			queryFn: async () => {
				reads += 1;
				return { rows: reads };
			},
		});
		const unsubscribe = observer.subscribe(() => {});
		/* Waits for the read in flight to finish, rather than for a clock. */
		const settled = async () => {
			for (let waited = 0; waited < 2_000; waited += 5) {
				const result = observer.getCurrentResult();
				if (!result.isFetching && result.status !== "pending") return;
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			throw new Error("the catalogue read never settled");
		};
		await settled();
		assert.equal(reads, 1, "one open is one read");
		focusManager.setFocused(false);
		await new Promise((resolve) => setTimeout(resolve, 5));
		focusManager.setFocused(true);
		// The focus event's read, when the policy allows one, has started by now;
		// `settled` waits for it to finish before the count is read.
		await new Promise((resolve) => setTimeout(resolve, 5));
		await settled();
		unsubscribe();
		/*
		 * `clear()` and `unmount()` before returning, as `panel-read-policy.test.mjs`
		 * does: the app defaults carry `gcTime: 10 min`, and a cache holding a
		 * finished query keeps a collection timer armed that outlives this FILE and
		 * hangs the runner rather than the test. `unmount` is the other half — the
		 * focus subscription `mount()` installed.
		 */
		client.clear();
		client.unmount();
		return reads;
	};

	/*
	 * The CONTROL first, so a negative reading below cannot be a harness that
	 * cannot express a focus read at all: the shipped defaults alone DO re-read,
	 * which is the behaviour the picker was living with.
	 */
	assert.equal(
		await readsAcrossAFocusCycle("inherited", {}),
		2,
		"the app's inherited policy re-lists on a focus change — this is the read the fix removes, and if it ever reads 1 the assertion below proves nothing",
	);
	assert.equal(
		await readsAcrossAFocusCycle("picker", {
			...SNAPSHOT_READ_OPTIONS,
			refetchOnReconnect: false,
		}),
		1,
		"with the picker's policy a blur-and-focus cycle issues no catalogue read at all, so no provider is re-asked because the user alt-tabbed back",
	);
});

test("a credential change drops the catalogue the renderer is holding", () => {
	/*
	 * The other half of the report, and the half the BACKEND cannot do: the route
	 * already drops its cached listing documents when a credential changes
	 * (`local_operator/providers/controller._invalidate_cached_listing`, and the
	 * shell `login` path beside it), so a re-ask after a sign-in is answered
	 * freshly. What was missing was the renderer ever asking again - its copy of
	 * the catalogue sat in the react-query store with a 60 s stale time and a 24h
	 * document behind it, and nothing about the sign-in reached it.
	 *
	 * Both points are asserted, and the KEY is asserted through the shared binding
	 * rather than as a literal: an invalidation that spells the key itself still
	 * passes a literal check while missing the picker's entry, which is the silent
	 * failure this pair exists to catch.
	 */
	const hooks = source("shared/api/local-operator/desktop-hooks.ts");
	assert.match(
		hooks,
		/catalogue: \["desktop", "models"\] as const/,
		"the catalogue key is registered once, as the prefix both picker keys sit under",
	);

	const detail = source("features/providers/provider-detail.tsx");
	assert.match(
		detail,
		/invalidateQueries\(\{ queryKey: desktopKeys\.providers \}\);[\s\S]{0,1200}?invalidateQueries\(\{ queryKey: desktopKeys\.catalogue \}\)/,
		"a successful sign-in drops the catalogue as well as the provider list",
	);

	const picker = source("features/chat/pickers/destination-pickers.tsx");
	assert.match(
		picker,
		/invalidateQueries\(\{ queryKey: desktopKeys\.accounts \}\);[\s\S]{0,1200}?invalidateQueries\(\{ queryKey: desktopKeys\.catalogue \}\)/,
		"removing an account drops the catalogue too, for the same reason",
	);
});

test("a completed Radient credential write commissions the account read", () => {
	/*
	 * The other half of the operator's report (2026-09-27): after a Radient
	 * re-sign-in completed, the sidebar foot kept reading "Account unavailable"
	 * because NO completion path re-commissioned the account read - the paths
	 * invalidated providers/catalogue/config/verdict but never `radientUserKeys`,
	 * and a read nobody re-asks cannot heal. A later Settings visit healed it
	 * only by mounting a new observer on the failed query.
	 *
	 * Round 1 narrowed the shape (M1): the completion must go through the hook
	 * module's ONE entry point `commissionAccountRead`, which clears, CANCELS a
	 * pre-write chain still asking - an invalidation alone JOINS a data-less
	 * chain and re-asks nothing - and only then invalidates. The pins below hold
	 * the entry point's three steps in order and both call sites to it.
	 *
	 * The KEY is asserted through the shared binding rather than as a literal,
	 * for the reason the catalogue pin above records: a call site that spells the
	 * key itself passes a literal check while missing every consumer that
	 * subscribes through the binding.
	 */
	const hook = source("shared/hooks/use-radient-user-query.ts");
	const authority = source("shared/hooks/radient-account-authority.ts");
	assert.match(
		authority,
		/export const radientUserKeys = \{\s*all: \["radient-user"\] as const,/,
		"the canonical account prefix is registered by the shared authority module",
	);
	assert.match(
		hook,
		/export \{ radientUserKeys \} from "\.\/radient-account-authority";/,
		"existing callers receive the same canonical binding through the hook module",
	);
	assert.match(
		hook,
		/import\s*\{[^}]*\bradientUserKeys\b[^}]*\}\s*from "\.\/radient-account-authority";/,
		"the hook consumes the same binding it reexports",
	);
	assert.doesNotMatch(
		hook,
		/(?:const|let|var) radientUserKeys\s*=/,
		"the hook must not recreate or shadow the canonical key",
	);
	assert.match(
		hook,
		/export async function commissionAccountRead\(/,
		"the completion paths' stable entry point remains exported by the hook module",
	);
	// Follow the brace-balanced function extraction used by browser-host.test,
	// not a character-distance pin that breaks when the auth fence is documented.
	const signature = hook.indexOf(
		"export async function commissionAccountRead(",
	);
	assert.notEqual(signature, -1);
	const open = hook.indexOf("{", signature);
	let depth = 0;
	let end = -1;
	for (let index = open; index < hook.length; index += 1) {
		if (hook[index] === "{") depth += 1;
		else if (hook[index] === "}" && --depth === 0) {
			end = index;
			break;
		}
	}
	assert.notEqual(end, -1, "commissionAccountRead body is balanced");
	const body = hook.slice(open + 1, end);
	// Statement anchors cannot be satisfied by the explanatory comment. Require
	// the new synchronous fence as well as the original clear/cancel/invalidate
	// ordering; do not weaken the original credential-completion contract.
	const statements = body.split("\n").map((line) => line.trim());
	const revoke = statements.indexOf(
		"beginRadientAuthorityTransition(queryClient);",
	);
	const clear = statements.indexOf("forgetAccountReadFailure();");
	const cancel = statements.indexOf(
		"await queryClient.cancelQueries({ queryKey: radientUserKeys.all });",
	);
	const invalidate = statements.indexOf(
		"await queryClient.invalidateQueries({ queryKey: radientUserKeys.all });",
	);
	const firstAwait = statements.findIndex((line) =>
		/\bawait\b/.test(line.replace(/\/\/.*$/, "")),
	);
	assert.ok(
		revoke >= 0 && revoke < firstAwait,
		"private authority is revoked before the first await",
	);
	assert.ok(
		revoke < clear && clear < cancel && cancel < invalidate,
		"the entry point revokes, clears, cancels any chain still asking, then invalidates",
	);

	const detail = source("features/providers/provider-detail.tsx");
	assert.match(
		detail,
		/import \{[\s\S]{0,200}?commissionAccountRead[\s\S]{0,200}?\} from "@shared\/hooks\/use-radient-user-query";/,
		"the panel imports the entry point's module directly (the barrel exports it as a type only)",
	);
	assert.match(
		detail,
		/invalidateQueries\(\{ queryKey: desktopKeys\.catalogue \}\);[\s\S]{0,2600}?if \(provider\.id === "radient"\) \{[\s\S]{0,120}?void commissionAccountRead\(queryClient\)/,
		"a Radient credential landing commissions the account read through the one entry point, with the catalogue",
	);

	const issue = source("shared/hooks/use-radient-session-issue.ts");
	assert.match(
		issue,
		/import \{[\s\S]{0,200}?commissionAccountRead[\s\S]{0,200}?\} from "@shared\/hooks\/use-radient-user-query";/,
		"the callout imports the entry point's module directly too",
	);
	assert.match(
		issue,
		/void commissionAccountRead\(queryClient\);[\s\S]{0,120}?await refreshVerdict\(\)/,
		"the composer callout's completed sign-in commissions the account read beside the verdict",
	);
});

test("one invalidation reaches both catalogue keys, and nothing else", async () => {
	/*
	 * QA round 1's Q-1 was a coverage gap rather than a defect: the credential half
	 * of the report ("a sign-in must drop the cache") was pinned as source text and
	 * its contract was measured in QA's own scratch harness, but nothing IN THE
	 * REPOSITORY executed it. The trap that gap hides is the silent one — an
	 * invalidation spelled against a key nobody reads leaves stale rows painted and
	 * reports success, which is exactly what the shared `desktopKeys.catalogue`
	 * binding exists to prevent.
	 *
	 * So this runs the SHIPPED binding against react-query's own cache: the binding
	 * is bundled (external packages, so it is the installed react-query, not a copy)
	 * and one non-exact invalidation is issued exactly as the two credential-change
	 * call sites issue it.
	 *
	 * WHAT IT DOES NOT REPLACE, stated so it is not read as more than it is: a real
	 * sign-in. No story mounts `ProviderDetail` and a real one needs a live backend,
	 * so the end-to-end walk stays unexecuted in this repository (QA round 1, Q-1).
	 * This is the half that can be executed here, and it is now a test rather than a
	 * one-off reading.
	 */
	const { QueryClient, desktopKeys } = await bundleInto(
		"catalogue-keys",
		`
		import { QueryClient } from "@tanstack/react-query";
		export { QueryClient };
		export { desktopKeys } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";
	`,
	);
	const client = new QueryClient();
	const registryKey = [...desktopKeys.catalogue, false];
	const liveKey = [...desktopKeys.catalogue, true];
	client.setQueryData(registryKey, {
		models: [{ provider: "anthropic", model_id: "claude-opus-5" }],
	});
	client.setQueryData(liveKey, {
		models: [{ provider: "anthropic", model_id: "claude-opus-5.5" }],
	});
	client.setQueryData(desktopKeys.providers, { items: [] });

	await client.invalidateQueries({ queryKey: desktopKeys.catalogue });

	const invalidated = (key) =>
		client.getQueryState(key)?.isInvalidated === true;
	assert.ok(
		invalidated(registryKey),
		"the registry document the dialog paints first is dropped",
	);
	assert.ok(
		invalidated(liveKey),
		"and the live one with it: one prefix, both keys ((invalidateQueries) matching is non-exact by default)",
	);
	assert.equal(
		invalidated(desktopKeys.providers),
		false,
		"and nothing else — the invalidation is scoped to the catalogue, so a credential change does not re-list the providers page's own queries",
	);
});

test("one binding answers which model the session is on", () => {
	/*
	 * UX U7. The ✓ and the header sentence read two different fields, so the
	 * dialog disagreed with itself for the whole window in which the owner's frame
	 * lagged a successful switch: the strip, the band and the row mark named the
	 * new model while the header still claimed the old one, measured over 100
	 * samples spanning 15.4 s and never resolving.
	 *
	 * The pin is the ONE binding both call sites read, plus the shape of the
	 * defect stated as a negative: a class edit or a refactor that re-derives
	 * either call site from `selected_model` alone has to delete the binding
	 * first, and that is the defect coming back.
	 *
	 * A DRAFT pane reads the backend's own `sessions.preview` answer for the same
	 * reason: there is no owner frame to reconcile against, so the alternative to
	 * that resolution is not "the owner's field" but nothing at all.
	 */
	const picker = source("features/chat/pickers/destination-pickers.tsx");
	assert.match(
		picker,
		// The window admits the settings-intents arm (PR #1823), which reads the
		// intent's target in place of the paint; the non-intent arm is unchanged.
		/const shownSelector = draft[\s\S]{0,400}?: \(pickedCurrent \?\? currentSelector\)/,
		"the picker's one answer to which model this session is on",
	);
	assert.match(
		picker,
		/modelSelector\(bandReadings\(draftFrontend, null\)\.identity\)/,
		"and a draft's answer is read through the SAME binding the strip prints, rather than a second precedence over the same two fields (review round 1, R4)",
	);
	/*
	 * The in-force row mark now lives in the extracted `modelPickerOptions`, which
	 * takes the binding as an argument rather than reading a field of its own — so
	 * the pin follows the code: the mark reads the parameter, and the memo passes
	 * the SAME `shownSelector` binding the strip prints. Both halves are asserted,
	 * because a function that took the argument while the memo passed a different
	 * field would satisfy either one alone.
	 */
	const options = picker.slice(
		picker.indexOf("export function modelPickerOptions"),
	);
	assert.match(
		options,
		/current:\s*options\.shownSelector === \(row\.selector \?\? row\.value\)/,
		"the in-force row mark reads that binding rather than a field of its own",
	);
	const memo = picker.slice(
		picker.indexOf("const options = useMemo"),
		picker.indexOf("const listing = catalogueListing"),
	);
	assert.match(
		memo,
		/modelPickerOptions\(scoped\.rows as CatalogueRow\[\],\s*\{[\s\S]*?shownSelector,/,
		"the memo hands the row builder the one binding, not a second reading",
	);
	assert.match(
		picker,
		/description=\{\s*draft\s*\?\s*shownSelector\s*\?\s*t\(\s*"ui\.chat\.pickers\.destination_pickers\.this_conversation_starts_on_and_keeps_running_on_it_choosing_another_cha"/,
		// Round 4's D10: the sentence names the CONVERSATION the draft becomes, not
		// one message of it - the pick rides `sessions.create` and the backend pins
		// the session to it, so "the first message only" was a scope the system does
		// not implement. It still must not call a session that does not exist a
		// session, which is what the draft register is for.
		"a draft's header sentence names the conversation the draft becomes, scope included",
	);
	assert.match(
		picker,
		/:\s*shownSelector\s*\?\s*t\(\s*"ui\.chat\.pickers\.destination_pickers\.this_session_runs_choosing_another_applies_to_this_session_only_unless_y"/,
		"and a session's keeps the sentence that names its scope",
	);
	assert.equal(
		t(
			`${PICKER_COPY}.this_conversation_starts_on_and_keeps_running_on_it_choosing_another_cha`,
			{ shownselector: "anthropic/claude-opus" },
		),
		"This conversation starts on anthropic/claude-opus and keeps running on it. Choosing another changes that; your default is unchanged.",
	);
	assert.equal(
		t(
			`${PICKER_COPY}.this_session_runs_choosing_another_applies_to_this_session_only_unless_y`,
			{ shownselector: "anthropic/claude-opus" },
		),
		"This session runs anthropic/claude-opus. Choosing another applies to this session only unless you also set it as the default.",
	);
	assert.doesNotMatch(
		picker,
		/This session runs \$\{currentSelector\}/,
		"the header cannot read the owner's field alone — that is UX U7",
	);
});

test("the pick is painted before the owner is awaited, and rolled back on refusal", () => {
	/*
	 * U1's ordering is the fix, so it is asserted as an ORDER rather than as
	 * three separate presences: a paint that happened after the await would still
	 * exist in the file and would register nothing until the round trip (1.1-4.2 s
	 * cold) had already finished.
	 *
	 * Two anchors, not a textual window. The window this test used to assert
	 * (`slice(await_ - 400, rollback)`) pinned the DISTANCE between three
	 * statements, so extracting a predicate or renaming a local moved it while the
	 * behaviour was intact (reviewer round 1, test design). Index comparison says
	 * the same thing without pinning the lines between.
	 */
	const picker = source("features/chat/pickers/destination-pickers.tsx");
	const onPick = picker.slice(picker.indexOf("const onPick = useCallback("));
	const paint = onPick.indexOf("canonical.paintPendingModel(model)");
	/*
	 * The anchor is the call's HEAD, not the whole statement. The dispatch now
	 * carries an options object (the busy repeat's opt-in, `resendWhileBusy`), so a
	 * literal `command.run("model", value)` no longer appears — and pinning the
	 * argument list is not what this test is about: the claim is that the paint
	 * happens BEFORE the call, whatever the call grows.
	 */
	const await_ = onPick.indexOf('await command.run("model", value');
	const rollback = onPick.indexOf("canonical.clearPendingModel()");
	assert.ok(
		paint > -1 && await_ > paint,
		"the optimistic paint must come before the command is awaited",
	);
	assert.ok(
		rollback > await_,
		"and the refusal path must drop it after the outcome is known",
	);

	/*
	 * UX U2, and the reason the outcome is no longer written on the close edge:
	 * closing during the wait is the natural response to a long one, and the
	 * refusal used to have no home by then. The note is written where the answer
	 * lands, from the same call's result, so the strip and the transcript cannot
	 * disagree.
	 */
	const note = onPick.indexOf(
		"ui.chat.pickers.destination_pickers.the_model_was_not_changed6dd4bb",
	);
	assert.ok(note > rollback, "the failure is reported when the answer arrives");
	assert.match(
		onPick,
		/note\(\s*t\(\s*"ui\.chat\.pickers\.destination_pickers\.the_model_was_not_changed6dd4bb"/,
		"the ordered note uses the keyed message",
	);
	assert.match(onPick, /failure\.text/, "in the strip's own words");
	assert.equal(
		t(`${PICKER_COPY}.the_model_was_not_changed6dd4bb`, {
			text: "backend refusal",
		}),
		"The model was not changed. backend refusal",
	);
	assert.doesNotMatch(
		picker,
		/closeWithOutcome/,
		"a write on the close edge is exactly the gap U2 filed",
	);
});

test("the handle reconciles the paint against the owner's own frames", () => {
	const hook = source("shared/hooks/use-canonical-session.ts");
	/*
	 * THE RULE MOVED, THE INVARIANT DID NOT. Both halves of the comparison now live
	 * in `frontendNamesModel` — shared with the picker's own "has this press landed"
	 * reading, so the two cannot disagree about what the session is running — and
	 * the hook calls it. A text scan of the hook would therefore pin a call shape
	 * instead of the rule. What is asserted instead:
	 *
	 *  1. BEHAVIOUR, on the shipped function: a frame naming EITHER the selected or
	 *     the effective model retires the paint, and an unrelated frame does not.
	 *     Dropping either half fails here — the bug this test exists to prevent is
	 *     the paint being retired by the wrong frame, or never retired at all.
	 *  2. WIRING: the reconciliation calls that rule, so the hook cannot grow its
	 *     own copy beside it.
	 *
	 * Behaviour is the stronger half: the old scan passed on a comparison that
	 * happened to mention both fields, while this fails if either branch stops
	 * being consulted.
	 */
	const SELECTED = { provider: "anthropic", model_id: "claude-opus-5" };
	const EFFECTIVE = { provider: "openai", model_id: "gpt-5.6-sol" };
	const frontendUnderTest = {
		selected_model: SELECTED,
		effective_model: EFFECTIVE,
	};
	assert.equal(
		frontendNamesModel(frontendUnderTest, "anthropic/claude-opus-5"),
		true,
		"the owner's selected model retires the paint",
	);
	assert.equal(
		frontendNamesModel(frontendUnderTest, "openai/gpt-5.6-sol"),
		true,
		"and so does the effective one: a fallback's frame is the owner's frame",
	);
	assert.equal(
		frontendNamesModel(frontendUnderTest, "anthropic/claude-haiku-4-5"),
		false,
		"an unrelated frame must not retire it",
	);
	assert.equal(
		frontendNamesModel(frontendUnderTest, null),
		false,
		"no selector, no confirmation",
	);
	assert.equal(
		frontendNamesModel(null, "anthropic/claude-opus-5"),
		false,
		"and no frame, no confirmation",
	);
	assert.match(
		hook,
		/frontendNamesModel\(frontend, painted\)/,
		"the reconciliation reads the shared rule rather than its own copy",
	);
	assert.match(hook, /const PENDING_MODEL_TIMEOUT_MS/);
	assert.match(hook, /pendingModel: null,/);

	// And the strip is what draws it, from the prop the page passes.
	const page = source("features/chat/components/chat-page.tsx");
	// Under `features.settings_intents` a durable intent's target outranks the
	// handle's paint (PR #1823: the pickers no longer arm the paint there); the
	// handle's paint is still what the strip draws everywhere else.
	// Hoisted into `effectivePendingModel` so `liveSessionStatus` memoizes on the resolved value.
	assert.match(
		page,
		/const effectivePendingModel = intentModel \?\? canonical\.pendingModel;[\s\S]*?pendingModel: effectivePendingModel,/,
	);
	const strip = source("features/chat/session-status/session-status-strip.tsx");
	/*
	 * Reviewer round 1, major 1: the paint outranks the IDENTITY reading only.
	 * The painted spec is a row — provider, model_id, display name — so
	 * `effortState` answers `null` for it (no `reasoning_efforts`), and the effort
	 * chip vanished for the whole 1.1-4.2 s pending window before this rule
	 * existed. The reading is now drawn from the in-force spec, which is also the
	 * honest reading for that window: that is the model the session is running.
	 */
	// The third argument is a durable effort intent's level (PR #1823), which
	// overrides only the level on the in-force spec, never the paint.
	assert.match(
		strip,
		/bandReadings\(frontend, pendingModel(?:, pendingEffort)?\)/,
	);
	assert.match(strip, /effortState\(readings\.effort\)/);
	assert.doesNotMatch(
		strip,
		/effortState\(model\)/,
		"the effort reading cannot be taken off the paint",
	);
	/*
	 * The pending state is no longer colour-and-tooltip only (U3), and its words
	 * are KEYED since #1761: the strip binds
	 * `t("ui.chat.session_status.switching_model")`. The copy is pinned beside the
	 * binding, because a status row bound over an emptied value is a pending state
	 * with no words again - the exact regression U3 removed.
	 */
	assert.match(strip, /t\("ui\.chat\.session_status\.switching_model"\)/);
	assert.equal(
		JSON.parse(readFileSync("src/i18n/catalogues/en/ui.chat.json", "utf8"))[
			"ui.chat.session_status.switching_model"
		],
		"Switching the model",
	);
});

test("the band does not take a reading off the optimistic paint", async () => {
	/*
	 * The BEHAVIOUR behind the pin above, exercised on the shipped rule rather
	 * than described: a session running a model with a ladder, plus a paint built
	 * the way the adapter builds one, must leave the effort reading intact. The
	 * reviewer reached this defect by bundling `session-model.ts` and calling
	 * `effortState` directly; this does the same through `bandReadings`, which is
	 * the function that decides it.
	 */
	const { bandReadings, effortState } = await bundleInto(
		"band-readings",
		`
		export { bandReadings, effortState } from "./src/renderer/src/features/chat/session-status/session-model";
	`,
	);
	const IN_FORCE = {
		provider: "anthropic",
		model_id: "claude-opus-5",
		display_name: "Claude Opus 5",
		reasoning_effort: "high",
		reasoning_efforts: ["minimal", "low", "medium", "high"],
	};
	const frontend = {
		selected_model: IN_FORCE,
		effective_model: IN_FORCE,
	};
	// The paint the adapter makes, verbatim: a provider, an id and a row label.
	const paint = {
		provider: "openai",
		model_id: "gpt-5.6-sol",
		display_name: "GPT-5.6 Sol",
	};

	const readings = bandReadings(frontend, paint);
	assert.equal(
		readings.identity,
		paint,
		"the identity reading is the user's paint, so the pick registers at once",
	);
	assert.equal(
		readings.effort,
		IN_FORCE,
		"and the effort reading stays on the model the session is running",
	);
	assert.notEqual(
		effortState(readings.effort),
		null,
		"the chip survives the pending window",
	);
	assert.equal(
		effortState(paint),
		null,
		"which is the defect: the painted spec has no ladder to read",
	);

	// The settled case, unchanged: both readings off the owner's own spec.
	const settled = bandReadings(frontend, null);
	assert.equal(settled.identity, IN_FORCE);
	assert.equal(settled.effort, IN_FORCE);
});

test("the listbox owns the pointer, and clears it on the way out", () => {
	const host = source("features/chat/pickers/picker-host.tsx");
	assert.match(host, /onMouseLeave=\{clearHovered\}/);
	// The defect's exact shape, pinned so it cannot come back by copy-paste: the
	// row that painted the dialog's own ground.
	assert.doesNotMatch(host, /isActive && "bg-elevated"/);
	/*
	 * UX U5: the scroll container reached the tab sequence on its own (Chrome
	 * makes a scrollable region focusable), drew a focus ring that reads as "this
	 * region is in play", and then answered neither arrow key nor Enter. `-1`
	 * keeps it programmatically reachable and out of the tab order, which is what
	 * the comment beside it had always claimed.
	 */
	assert.match(host, /tabIndex=\{-1\}/);
	const contract = contractSource();
	assert.match(
		contract,
		/picker option row selection ground/,
		"the call site is pinned in the theme gate too, where a palette edit cannot hide it",
	);
});

/* ------------------------------------------------- the search matcher */

/*
 * The operator typed `grok 4.7` into the desktop model picker and got
 * `Nothing matches.` while `openrouter/x-ai/grok-4.7` and
 * `openrouter/openai/gpt-6-luna` sat in the catalogue. These tests pin the rule
 * that answers it, and its BOUNDARY — the round-1 review found the first
 * revision of it both too narrow (a query the TUI resolves still answered
 * `Nothing matches.`: R1-1 / UX U1) and too wide (it changed every OTHER
 * picker's filter, so `/` stopped listing commands: R1-3).
 *
 * What the rule is now, and the three things a test has to hold apart:
 *
 *   1. `filterPickerOptions` is the DEFAULT filter and is UNCHANGED — the
 *      contiguous lowercase substring test every picker has always used. The
 *      commands, providers, MCP and session pickers still read it, and the test
 *      below pins `/` against a command row so it cannot regress again (R1-3).
 *   2. `matchModelPickerOptions` is the model picker's own rule, opted into
 *      through `PickerHost`'s `matcher` prop by `ModelPicker` alone. Two pools,
 *      the second only when the first is empty: a normalised contiguous/term
 *      pass, then a character SUBSEQUENCE pass for the compact and elided
 *      spellings `rank_rows` resolves (R1-1 / UX U1).
 *   3. The ADAPTER has to feed it the name as well — a green rule with an unfed
 *      haystack is the defect intact.
 *
 * The normaliser is the backend's (`model/ranking.py:_match_key`) so the two
 * surfaces agree about what a query means; the ROWS the tests resolve with are
 * the operator's own listing strings (`Grok 4.7`, `GPT-6 Luna`, `Claude Opus
 * 5.5`, `Nano Banana` — read out of
 * `~/.local-operator/cache/models-dev.listing.json`), because a fixture whose
 * names no listing publishes proves the mechanism while being unable to answer
 * the query the report is about (design D2).
 */

/**
 * A row shaped the way the catalogue serves one.
 *
 * The `openrouter` rows carry the honest RESELLER label: the backend's naming
 * rule degrades an aggregator's label to its own selector, so `label` here is
 * NOT the pretty human name — it is `x-ai/grok-4.7` against a selector of
 * `openrouter/x-ai/grok-4.7`. The listing's words therefore reach the filter
 * only through `listing_name`, and the direct provider's pretty label (`Claude
 * Opus 5`) is the control that already worked through the label.
 */
/**
 * The rows, as SPECS, so both haystacks can be derived from one description:
 * the shipped one (with the listing name) and the pre-PR one (without it). The
 * price pair and the context window are part of both — they are the row's own
 * data, and the D2 cases below are about a query reaching them by accident.
 */
const SPECS = [
	{
		provider: "anthropic",
		model_id: "claude-opus-5",
		label: "Claude Opus 5",
		listing_name: "Claude Opus 5",
		price: "$15/75",
		meta: "200k",
	},
	{
		provider: "anthropic",
		model_id: "claude-opus-5-5",
		label: "Claude Opus 5.5",
		listing_name: "Claude Opus 5.5",
		price: "$15/75",
		meta: "200k",
	},
	{
		provider: "openai",
		model_id: "gpt-5.4",
		label: "GPT-5.4",
		price: "$1.25/10",
		meta: "400k",
	},
	{
		provider: "anthropic",
		model_id: "claude-sonnet-5",
		label: "Claude Sonnet 5",
		price: "$3/15",
		meta: "200k",
	},
	{
		provider: "openrouter",
		model_id: "x-ai/grok-4.7",
		listing_name: "Grok 4.7",
		price: "$3/15",
		meta: "256k",
		aggregated: true,
	},
	{
		provider: "openrouter",
		model_id: "openai/gpt-6-luna",
		listing_name: "GPT-6 Luna",
		price: "$3/15",
		meta: "400k",
		aggregated: true,
	},
	/* The name-only row: `Nano Banana` appears in no id it carries. */
	{
		provider: "openrouter",
		model_id: "google/gemini-2.5-flash-image",
		listing_name: "Nano Banana",
		price: "$3/15",
		meta: "33k",
		aggregated: true,
	},
	/*
	 * The OpenRouter auto-router, placed BEFORE `radient/auto` below so the
	 * catalogue order is the worst case the lift has to overcome (see the
	 * preferred-router test): provider-grouped order serves openrouter's rows
	 * first, which is exactly how `openrouter/openrouter/auto` came to lead a
	 * search for `auto`.
	 */
	{
		provider: "openrouter",
		model_id: "openrouter/auto",
		label: "Auto",
		listing_name: "Auto",
		price: "$3/15",
		meta: "200k",
		aggregated: true,
	},
	{
		provider: "radient",
		model_id: "auto",
		label: "Auto",
		listing_name: "Automatic",
		price: "$3/15",
		meta: "200k",
		aggregated: true,
	},
];

/**
 * One spec as the picker's option, the way `modelPickerOptions` builds one.
 *
 * `listingName: false` reproduces the PRE-PR haystack: the same row without
 * `listing_name` in its keywords, which is the comparison the no-drop test and
 * the adapter's own load-bearing half are measured against.
 */
const optionOf = (spec, { listingName = true } = {}) => ({
	value: `${spec.provider}/${spec.model_id}`,
	label: spec.label ?? spec.model_id,
	description: `${spec.provider}${spec.aggregated ? ", aggregated" : ""}${
		spec.price ? ` · ${spec.price}` : ""
	}`,
	meta: spec.meta,
	keywords: [
		listingName ? spec.listing_name : undefined,
		spec.provider,
		spec.model_id,
	].filter((term) => typeof term === "string" && term.trim() !== ""),
});

const [
	OPUS,
	OPUS55,
	GPT54,
	SONNET,
	GROK,
	LUNA,
	NANO,
	OPENROUTER_AUTO,
	RADIENT_AUTO,
] = SPECS.map((spec) => optionOf(spec));
const CATALOGUE_OPTIONS = [
	OPUS,
	OPUS55,
	GPT54,
	SONNET,
	GROK,
	LUNA,
	NANO,
	OPENROUTER_AUTO,
	RADIENT_AUTO,
];

/** The same rows as the PRE-PR haystack: no `listing_name`, everything else alike. */
const PRE_PR_OPTIONS = SPECS.map((spec) =>
	optionOf(spec, { listingName: false }),
);

const valuesOf = (options) => options.map((option) => option.value);

/*
 * The PRE-PR rule, frozen verbatim in the test that must not outlive it: the
 * joined lowercase substring test over the PRE-PR haystack (`[provider,
 * model_id]`). It is here so "nothing that matched before is dropped" can be
 * executed instead of argued (R1-4).
 */
const prePrFilter = (options, query) => {
	const needle = query.trim().toLowerCase();
	if (!needle) return options;
	return options.filter((option) =>
		[option.label, option.value, option.description ?? "", option.meta ?? ""]
			.concat(option.keywords ?? [])
			.join(" ")
			.toLowerCase()
			.includes(needle),
	);
};
const prePrHaystack = () => PRE_PR_OPTIONS;

test("the match key mirrors the backend's normalisation, both sides alike", () => {
	/*
	 * The exact rule, stated once. Every run of non-alphanumerics becomes ONE
	 * space, so the id's hyphens and slash and the name's colon and spaces all
	 * read as the same separators. `[^0-9a-z]` and not `\W`: `\W` keeps the
	 * underscore a word character and the backend's class does not.
	 */
	assert.equal(modelPickerMatchKey("x-ai/grok-4.7"), "x ai grok 4 7");
	assert.equal(modelPickerMatchKey("Grok 4.7"), "grok 4 7");
	assert.equal(modelPickerMatchKey("Claude Opus 5.5"), "claude opus 5 5");
	assert.equal(modelPickerMatchKey("grok 4.7"), "grok 4 7");
	assert.equal(modelPickerMatchKey("grok-4.7"), "grok 4 7");
	assert.equal(modelPickerMatchKey("grok_4.7"), "grok 4 7");
	assert.equal(
		modelPickerMatchKey("a__b"),
		"a b",
		"underscores are separators, as in the backend",
	);
	assert.equal(
		modelPickerMatchKey("  padded  "),
		"padded",
		"the trim matches the backend's `.strip()`",
	);
});

test("the operator's spellings all resolve the models, and only those", () => {
	for (const query of [
		"grok 4.7",
		"grok-4.7",
		"Grok 4.7",
		"GROK 4.7",
		"x-ai/grok-4.7",
	]) {
		assert.deepEqual(
			valuesOf(matchModelPickerOptions(CATALOGUE_OPTIONS, query)),
			["openrouter/x-ai/grok-4.7"],
			`"${query}" must resolve exactly the Grok row`,
		);
	}
	for (const query of ["gpt 6 luna", "gpt-6-luna", "GPT 6 Luna"]) {
		assert.deepEqual(
			valuesOf(matchModelPickerOptions(CATALOGUE_OPTIONS, query)),
			["openrouter/openai/gpt-6-luna"],
			`"${query}" must resolve exactly the Luna row`,
		);
	}
	/*
	 * `openai gpt` is the multi-term case, and it resolves BOTH OpenAI rows —
	 * `gpt-5.4`'s own selector is `openai/gpt-5.4`, so this is the term pass
	 * answering the words the user typed, not a widened haystack: the fixture has
	 * held two `openai` rows since the 5.4 case below was added.
	 */
	assert.deepEqual(
		valuesOf(matchModelPickerOptions(CATALOGUE_OPTIONS, "openai gpt")),
		[GPT54.value, "openrouter/openai/gpt-6-luna"],
	);
	/*
	 * The name-only case, and it has to be a REAL one: `Nano Banana` is the name
	 * `openrouter/google/gemini-2.5-flash-image` publishes, and no id the row
	 * carries holds either word — so a haystack without `listing_name` answers
	 * nothing at all, however good the normalisation is (design D2).
	 */
	assert.deepEqual(
		valuesOf(matchModelPickerOptions(CATALOGUE_OPTIONS, "nano banana")),
		["openrouter/google/gemini-2.5-flash-image"],
		"a listing name is a match target, in the words the listing publishes",
	);
	/*
	 * The report's second spelling, against a catalogue that holds the minor. The
	 * 5.5 query answers the 5.5 row and NOT its major sibling: `opus 5 5` is not a
	 * substring of `claude opus 5`, and the ranker scores the same way, so
	 * answering both would be the desktop inventing a match the backend does not
	 * have. A minor version is a different model, not a looser spelling of the
	 * one below it.
	 */
	assert.deepEqual(
		valuesOf(matchModelPickerOptions(CATALOGUE_OPTIONS, "opus 5.5")),
		[OPUS55.value],
	);
});

/*
 * R1-1 / UX U1, the round-1 MAJOR. Two independent streams measured that the
 * desktop answered `Nothing matches.` for queries the backend's `rank_rows`
 * resolves (local-operator v0.62.11), so the PR's "one rule, two readers" claim
 * was not true of MEMBERSHIP. Each query here is one of theirs, and the reason
 * it used to fail is named beside it.
 */
test("the compact and provider-first spellings the backend resolves also resolve here", () => {
	// Provider, then name: adjacent AND in haystack order was the old test, and
	// the row's own text orders the words the other way round (`openrouter`,
	// then `x-ai/grok-4.7`), so the terms must not have to be adjacent.
	assert.deepEqual(
		valuesOf(matchModelPickerOptions(CATALOGUE_OPTIONS, "openrouter grok")),
		["openrouter/x-ai/grok-4.7"],
	);
	// Elisions: no substring carries these, and `rank_rows` resolves all three.
	for (const query of ["grok47", "grok 47"]) {
		assert.deepEqual(
			valuesOf(matchModelPickerOptions(CATALOGUE_OPTIONS, query)),
			["openrouter/x-ai/grok-4.7"],
			`"${query}" is the backend's measured resolution`,
		);
	}
	assert.deepEqual(
		valuesOf(matchModelPickerOptions(CATALOGUE_OPTIONS, "gpt6luna")),
		["openrouter/openai/gpt-6-luna"],
	);
	assert.deepEqual(
		valuesOf(matchModelPickerOptions(CATALOGUE_OPTIONS, "opus5")),
		[OPUS.value, OPUS55.value],
		"`opus5` resolves the family, as it does on the backend",
	);
	/*
	 * …and the fallback stays a FALLBACK. `opu` is a subsequence of
	 * `openrouter`, so membership by subsequence alone listed every row in the
	 * catalogue three characters into a search for `opus` — a new defect in the
	 * flow this file exists for. The backend answers it the same way: the
	 * substring pool, when non-empty, REPLACES the fuzzy one.
	 */
	assert.deepEqual(
		valuesOf(matchModelPickerOptions(CATALOGUE_OPTIONS, "opu")),
		[OPUS.value, OPUS55.value],
		"a query with contiguous hits is not widened by the fuzzy pool",
	);
});

test("a query that matches nothing returns nothing, and the tiers survive", () => {
	assert.deepEqual(
		matchModelPickerOptions(CATALOGUE_OPTIONS, "zzz"),
		[],
		"no match is an empty list, not the whole catalogue",
	);
	assert.deepEqual(
		matchModelPickerOptions(CATALOGUE_OPTIONS, "opus 6"),
		[],
		"a version the family does not hold is not answered by its sibling",
	);

	/*
	 * TWO EMPTY-ISH CASES. Blank lists everything; punctuation-only carries no
	 * words and must return NOTHING. Folding them together replaces the list with
	 * the whole catalogue on one `.` keystroke — the old rule matched rows whose
	 * text contains the character (5 of this fixture's 12 rows for a lone `.`),
	 * and the backend measured `'.'` taking 257 to 574 rows — which reads as the
	 * box doing the opposite of the ask.
	 */
	assert.deepEqual(
		matchModelPickerOptions(CATALOGUE_OPTIONS, "   "),
		CATALOGUE_OPTIONS,
		"whitespace is 'typed nothing', so the catalogue lists in its own order",
	);
	for (const punctuation of [".", "!", "...", "-", "///", "/"]) {
		assert.deepEqual(
			matchModelPickerOptions(CATALOGUE_OPTIONS, punctuation),
			[],
			`"${punctuation}" carries no words and matches nothing`,
		);
	}

	/*
	 * A term may not land in an unrelated FIELD. The haystack is a row's label,
	 * selector, provider line, context window and names joined, and matching a
	 * multi-term query across that join is how `opus 6` answers a Claude Opus row
	 * whose context window reads `256k`. Per-string is what stops it, and on the
	 * backend each string is scored on its own for the same reason.
	 */
	const wideGround = {
		value: "anthropic/claude-opus-4-5",
		label: "Claude Opus 4.5",
		description: "anthropic",
		meta: "256k",
		keywords: ["Claude Opus 4.5", "anthropic", "claude-opus-4-5"],
	};
	assert.deepEqual(
		matchModelPickerOptions([wideGround], "opus 6"),
		[],
		"the `6` in a 256k context window is not part of the model's name",
	);

	/*
	 * MEMBERSHIP ONLY, with the one named exception pinned by the preferred-
	 * router test below. The picker's tiers are untouched: an aggregator whose
	 * NAME scored better must not be promoted over a direct provider's row.
	 * The `o` case matches every row in catalogue order EXCEPT that
	 * `radient/auto` is lifted first by that exception — the assertion is the
	 * lifted order, not the input order, and it is stated so the exception
	 * cannot quietly widen.
	 */
	assert.deepEqual(valuesOf(matchModelPickerOptions([LUNA, GROK], "luna")), [
		"openrouter/openai/gpt-6-luna",
	]);
	assert.deepEqual(
		valuesOf(matchModelPickerOptions(CATALOGUE_OPTIONS, "o")),
		[
			"radient/auto",
			...CATALOGUE_OPTIONS.filter(
				(option) => option.value !== "radient/auto",
			).map((option) => option.value),
		],
		"every row matched, catalogue order with radient/auto lifted first",
	);
	const ordered = [GROK, OPUS, LUNA];
	assert.deepEqual(
		valuesOf(matchModelPickerOptions(ordered, "opus")),
		[OPUS.value],
		"the surviving row keeps the order the catalogue gave it",
	);
});

/*
 * R1-4, executed rather than argued. The review's point was that the PR body's
 * "nothing that matched before is dropped" was contradicted by its own capture —
 * so the property is asserted here over the PRE-PR rule and the PRE-PR haystack,
 * with the punctuation-only queries excluded because THAT narrowing is the
 * deliberate half (`'.'` goes from 'rows whose text contains a dot' to none).
 */
test("nothing that matched the pre-PR rule is dropped by the model rule", () => {
	const before = prePrHaystack();
	const queries = [
		"grok 4.7",
		"grok",
		"gpt 6 luna",
		"luna",
		"opus 5",
		"opus 5.5",
		"claude",
		"anthropic",
		"openrouter",
		"openai/gpt-6-luna",
		"x-ai/grok-4.7",
		"o",
		"5",
		"$3/15",
		"free",
		"zzz",
	];
	for (const query of queries) {
		for (const option of prePrFilter(before, query)) {
			assert.ok(
				valuesOf(matchModelPickerOptions(CATALOGUE_OPTIONS, query)).includes(
					option.value,
				),
				`"${query}" matched ${option.value} before this change and must still`,
			);
		}
	}
});

/*
 * D2, the round-1 second pass's MAJOR, and the half of it that is about the
 * NORMALISER rather than the pools. A join before normalisation fuses adjacent
 * fields: the Luna row's `… · $3/15` and its `400k` concatenate into
 * `3 15 400k`, in which `5 4` — the query `5.4` — is a substring of `1[5 4]00k`.
 * So `5.4` re-admitted `openai/gpt-6-luna`, a row whose text holds no `5.4` at
 * all, against base's 1 row and the merged ranker's 1 row.
 *
 * The other half is what the widened pools are allowed to read. `3 15` and
 * `1.25 10` were base-0 and ranker-0 queries that matched here, and per-field
 * normalisation alone does NOT fix them: `$3/15` normalises to exactly `3 15`
 * INSIDE its own field, so a `.some()` over every field still answers four
 * rows. The row's own DATA (price pair, provider line, context window) therefore
 * stays on the pre-PR contiguous test, and the normalised pools read the strings
 * that NAME the model. Per-field matching is what removes the fusion; the
 * naming/data split is what stops a normalised term reaching a price.
 */
test("no field is joined to another, and a query cannot reach a row's data", () => {
	// Base and the merged ranker both answer `5.4` with the GPT-5.4 row alone.
	assert.deepEqual(
		valuesOf(matchModelPickerOptions(CATALOGUE_OPTIONS, "5.4")),
		[GPT54.value],
	);
	assert.ok(
		!valuesOf(matchModelPickerOptions(CATALOGUE_OPTIONS, "5.4")).includes(
			LUNA.value,
		),
		"the `5 4` inside `1[5 4]00k` is a boundary artefact, not a spelling",
	);
	// Ranker 0, base 0 — and 0 here.
	for (const query of ["3 15", "1.25 10", "15 75", "15 200k", "400k 3"]) {
		assert.deepEqual(
			matchModelPickerOptions(CATALOGUE_OPTIONS, query),
			[],
			`"${query}" is a price line or a boundary fuse, and matches nothing`,
		);
	}
	// The row's data is still searchable EXACTLY as it was before this change:
	// the pre-PR test runs per field, so a price typed with its own punctuation
	// and a context window still resolve their rows.
	for (const query of ["$3/15", "256k", "aggregated", "openai · $1.25/10"]) {
		assert.ok(
			matchModelPickerOptions(CATALOGUE_OPTIONS, query).length > 0,
			`"${query}" is a real, visible string of at least one row`,
		);
	}
});

/*
 * R1-3, the round-1 MINOR that was the widest defect in the first revision: the
 * new rule was `PickerHost`'s filter, so EVERY panel inherited it and typing `/`
 * into **Search commands** — whose rows label themselves `/model  (/m)` — went
 * from listing every command to `Nothing matches.`. The fix is scoping, not a
 * tweak: the default filter is unchanged and a surface with a different rule
 * opts in. Both halves are pinned here, the default by EXECUTION and the wiring
 * by source text (the discipline this file already follows for the adapters).
 */
test("the default filter is untouched, so the commands picker still lists on `/`", () => {
	const commands = ["/model  (/m)", "/help  (/h)", "/clear", "/new"].map(
		(label) => ({
			value: label.split(" ")[0],
			label,
			description: "Command",
		}),
	);
	assert.deepEqual(
		valuesOf(filterPickerOptions(commands, "/")),
		["/model", "/help", "/clear", "/new"],
		"a wordless query is a REAL query for a surface whose rows start with it",
	);
	assert.deepEqual(valuesOf(filterPickerOptions(commands, "clear")), [
		"/clear",
	]);
	assert.deepEqual(
		valuesOf(filterPickerOptions(commands, "   ")),
		valuesOf(commands),
	);
	// The model rule is the other side of the same seam, and it must NOT leak.
	assert.deepEqual(matchModelPickerOptions(CATALOGUE_OPTIONS, "/"), []);

	const host = source("features/chat/pickers/picker-host.tsx");
	assert.match(
		host,
		/matcher = filterPickerOptions/,
		"the default matcher is the unchanged generic filter",
	);
	const picker = source("features/chat/pickers/destination-pickers.tsx");
	assert.match(
		picker,
		/matcher=\{matchModelPickerSearchFlat\}/,
		"the model picker is the one surface that opts into its own rule",
	);
});

/*
 * The preferred-router lift. Typing `auto` previously led with
 * `openrouter/openrouter/auto` because the catalogue is provider-grouped
 * (openrouter before radient) and the matcher preserved that order — so the
 * first row a user could hit Enter on was a different router than the one they
 * meant. The lift mirrors `ranking.py`'s `_PREFERRED_ROUTER` rung: query-
 * independent, but NEVER across the connected tier, so an unconnected
 * radient/auto stays below a connected row.
 */
test("matchModelPickerSearchFlat keeps browse grouped and flattens a typed query", () => {
	const openrouterRow = {
		...OPENROUTER_AUTO,
		group: "openrouter",
		routeLabel: "openrouter",
		ariaContext: "openrouter",
		description: "$3/15",
	};
	// A promoted Recents row already leads with its provider.
	const recentsRow = {
		...RADIENT_AUTO,
		group: "Recents",
		groupKind: "recents",
		routeLabel: "radient",
		ariaContext: "radient",
		description: "radient · $3/15",
	};
	const rows = [openrouterRow, recentsRow];
	// Browse (empty or whitespace query): the provider sections and object
	// identities are returned untouched so the grouped list stays grouped.
	assert.equal(matchModelPickerSearchFlat(rows, ""), rows);
	assert.equal(matchModelPickerSearchFlat(rows, "   "), rows);
	// A typed query is ONE flat ranked list: groups cleared, route named once.
	const flat = matchModelPickerSearchFlat(rows, "auto");
	assert.deepEqual(valuesOf(flat), [
		"radient/auto",
		"openrouter/openrouter/auto",
	]);
	for (const option of flat) {
		assert.equal(
			option.group,
			undefined,
			"no heading interrupts ranked results",
		);
		assert.equal(option.groupKind, undefined);
	}
	assert.notEqual(flat[0], recentsRow, "flat rows are fresh identities");
	assert.equal(
		flat.find((option) => option.value === "radient/auto")?.description,
		"radient · $3/15",
		"a Recents row that already names its route is not prefixed twice",
	);
	assert.equal(
		flat.find((option) => option.value === "openrouter/openrouter/auto")
			?.description,
		"openrouter · $3/15",
		"a section row gains its provider ahead of the section line",
	);
	// A row with no second line gets the bare route; one whose second line IS
	// the route keeps it once.
	const bare = matchModelPickerSearchFlat(
		[
			{ ...openrouterRow, description: undefined },
			{ ...recentsRow, description: "radient" },
		],
		"auto",
	);
	assert.deepEqual(
		bare.map((option) => option.description),
		["radient", "openrouter"],
	);
});

test("radient/auto leads an `auto` search, within its own tier", () => {
	const connect = (option) => ({
		...option,
		action: { kind: "connect", provider: option.value.split("/")[0] },
	});
	const inSection = (option, group) => ({ ...option, group });
	for (const query of ["auto", "aut", "au"]) {
		for (const group of [undefined, "openrouter"]) {
			const rows = [
				inSection(OPENROUTER_AUTO, group),
				inSection(RADIENT_AUTO, group),
			];
			assert.equal(
				matchModelPickerOptions(rows, query)[0].value,
				"radient/auto",
				`"${query}" must lead with radient/auto, not openrouter/openrouter/auto`,
			);
		}
	}
	// The full catalogue, worst-case order: openrouter/auto merely present is
	// no excuse for radient/auto to sit behind it, and every other row keeps
	// its relative order around the lifted row.
	assert.deepEqual(
		valuesOf(matchModelPickerOptions(CATALOGUE_OPTIONS, "auto")),
		["radient/auto", "openrouter/openrouter/auto"],
	);
	// The tier is read from `action`, not from the provider heading: a
	// needs-sign-in radient/auto never displaces a connected openrouter/auto,
	// whatever section each sits in.
	const acrossTiers = [
		inSection(OPENROUTER_AUTO, "openrouter"),
		inSection(connect(RADIENT_AUTO), "radient"),
	];
	assert.equal(
		matchModelPickerOptions(acrossTiers, "auto")[0].value,
		"openrouter/openrouter/auto",
		"an unconnected radient/auto must not outrank a connected row",
	);
	// And the preferred router still leads its own tier when the row it would
	// displace lives under a different provider heading: both connected.
	const connectedRadient = [
		inSection(OPENROUTER_AUTO, "openrouter"),
		inSection(RADIENT_AUTO, "radient"),
	];
	assert.equal(
		matchModelPickerOptions(connectedRadient, "auto")[0].value,
		"radient/auto",
		"provider headings are not tiers: a connected radient/auto still lifts over a connected openrouter/auto",
	);
});

test("the adapter feeds the human name into the haystack", () => {
	/*
	 * The pure rule above is necessary but not sufficient: the operator's symptom
	 * needs the ADAPTER to hand the rule the name. That half is pinned as source
	 * text, the discipline this file already follows for `destination-pickers`
	 * (its WIRING is read as text; its DECISIONS are exported and executed),
	 * because bundling that module pulls MUI onto the harness's runtime import
	 * graph, which the other entry points here deliberately avoid.
	 *
	 * Three things, each the failure it prevents:
	 *   - `listing_name` is IN the option's `keywords` (the haystack the operator
	 *     needed);
	 *   - the row builder is a pure exported function the component calls, so a
	 *     test could exercise it — and the memo passes the one binding, not a
	 *     second reading;
	 *   - a term that says nothing is dropped, because a blank haystack entry is
	 *     true of every row and useful to none. NOT because an omitted name would
	 *     otherwise match everything: it cannot — the backend ships
	 *     `listing_name: ""` rather than omitting the field, and the empty string
	 *     normalises away either way (R1-2, corrected).
	 */
	const picker = source("features/chat/pickers/destination-pickers.tsx");
	const builder = picker.slice(
		picker.indexOf("export function modelPickerOptions"),
	);
	assert.match(
		builder,
		/keywords:\s*\[[\s\S]*?row\.listing_name[\s\S]*?row\.provider[\s\S]*?row\.model_id/,
		"the listing's own words lead the haystack, beside the id",
	);
	assert.match(
		builder,
		/\.filter\(\s*\(term\): term is string =>[\s\S]*?typeof term === "string" && term\.trim\(\) !== ""/,
		"a term that says nothing is dropped rather than carried as an empty string",
	);
	assert.match(
		builder,
		/const humanLabel = \(row: CatalogueRow\) =>\s*row\.listing_name\?\.trim\(\) \|\| row\.label \|\| row\.model_id;/,
		"the displayed label leads with the listing's human name, then the label, then the id",
	);
});

test("the omitted-name case cannot match every query, over the real rule", () => {
	/*
	 * The behavioural half of the pin above, over the SHIPPED rule: a haystack
	 * built the way the adapter builds one — name present or absent — must never
	 * match a query it should not. The backend DOES ship the field rather than
	 * omit it (`CatalogueEntry.listing_name` is keyword-only with `default=""`, and
	 * the route serialises `dataclasses.asdict(row)`), so the absent case is the
	 * older backend; both are built here, and neither may match everything by
	 * virtue of an empty term.
	 */
	const withName = {
		value: "openrouter/x-ai/grok-4.7",
		label: "x-ai/grok-4.7",
		description: "openrouter",
		keywords: ["Grok 4.7", "openrouter", "x-ai/grok-4.7"],
	};
	const withoutName = {
		value: "anthropic/claude-opus-5",
		label: "Claude Opus 5",
		description: "anthropic",
		keywords: ["anthropic", "claude-opus-5"],
	};
	const emptyName = {
		...withoutName,
		keywords: ["", "anthropic", "claude-opus-5"],
	};
	assert.deepEqual(
		valuesOf(matchModelPickerOptions([withName, withoutName], "grok 4.7")),
		["openrouter/x-ai/grok-4.7"],
	);
	assert.deepEqual(
		valuesOf(matchModelPickerOptions([withName, withoutName], "nano banana")),
		[],
		"a name query resolves nothing when no row carries that name",
	);
	// The row with NO name must not match a name query, and must not match
	// everything by virtue of an empty term.
	assert.deepEqual(matchModelPickerOptions([withoutName], "luna"), []);
	assert.deepEqual(valuesOf(matchModelPickerOptions([withoutName], "claude")), [
		"anthropic/claude-opus-5",
	]);
	assert.deepEqual(
		valuesOf(matchModelPickerOptions([emptyName], "claude")),
		["anthropic/claude-opus-5"],
		"a blank listing name is not a wildcard",
	);
	assert.deepEqual(matchModelPickerOptions([emptyName], "nano banana"), []);
});

/* ------------------------------------------- the fast picker's current dial */

/*
 * UX round 1, U2: the `/fast` row and the chip both state the dial, and the
 * picker the row opens was the one surface that hid it — `On`/`Off` with
 * NEITHER marked, right after a row that had just said `currently on`. The fix
 * is the same tri-state every surface reads, spelled as a decision the
 * component calls (`fastPickerOptions`), so these cases pin exactly what the
 * picker shows for each dial state.
 */
test("the fast picker marks the current dial, and no-tier marks nothing", () => {
	const marked = (state) =>
		fastPickerOptions(state)
			.filter((option) => option.current)
			.map((option) => option.value);
	assert.deepEqual(marked("on"), ["on"]);
	assert.deepEqual(marked("off"), ["off"]);
	// No tier is NOT a state: neither option is marked, the same reason the row
	// prints no slot and the badge hides.
	assert.deepEqual(marked(null), []);
	// The rows keep their vocabulary and order; the mark is the addition.
	assert.deepEqual(
		fastPickerOptions("on").map((option) => [option.value, option.label]),
		[
			["on", "On"],
			["off", "Off"],
		],
	);
});

test("the fast picker reads the spec in force through the shared tri-state", () => {
	/*
	 * The wiring a bundle cannot reach is pinned as source text, the discipline
	 * this file states at the top: the component must ask `fastModeState` for
	 * the spec-in-force read (`effective_model ?? selected_model` — the same
	 * spec the `/fast` row's slot states) and hand the answer to the tested
	 * builder; a rebuilt array or a second read would drift from the cases
	 * above.
	 */
	const file = source("features/chat/pickers/destination-pickers.tsx");
	assert.match(file, /fastPickerOptions\(dial\)/);
	assert.match(file, /const dial = fastModeState\(/);
	assert.match(file, /runningFrontend\(canonical\)\?\.effective_model \?\?/);
	assert.match(file, /runningFrontend\(canonical\)\?\.selected_model/);
});

/* ------------------------------------------------- the remediation round */

/*
 * The provider rail's focus ring is drawn INSET, and the rule that draws it must
 * stay UNLAYERED (review round 1, R-MAJOR-1 = D-D1).
 *
 * `focus-visible:outline-offset-[-1.5px]` sat in Tailwind's utilities layer and
 * never applied: the unlayered `html :focus-visible { outline-offset: 2px }` wins
 * whatever the specificity. Measured live, that drew the provider ring 2px
 * OUTSIDE the rail button inside the rail's own scrollport, so only the two
 * horizontal bars survived the clip. Both halves of the fix are pinned here: the
 * unlayered rule exists outside every `@layer` block, and the inert utility is
 * gone from both sites so nobody trusts it again.
 */
const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const layerSpans = (css) => {
	const stripped = stripCssComments(css);
	const spans = [];
	let depth = 0;
	for (let i = 0; i < stripped.length; i++) {
		const ch = stripped[i];
		if (ch === "{") {
			depth++;
			continue;
		}
		if (ch === "}") {
			depth = Math.max(0, depth - 1);
			continue;
		}
		if (depth === 0 && stripped.startsWith("@layer", i)) {
			const open = stripped.indexOf("{", i);
			const semi = stripped.indexOf(";", i);
			if (open === -1 || (semi !== -1 && semi < open)) continue;
			let d = 0;
			let end = open;
			for (; end < stripped.length; end++) {
				if (stripped[end] === "{") d++;
				else if (stripped[end] === "}" && --d === 0) break;
			}
			spans.push([i, end]);
			i = end;
		}
	}
	return spans;
};
const insideAnyLayer = (css, index) => {
	const at = stripCssComments(css.slice(0, index)).length;
	return layerSpans(css).some(([start, end]) => at > start && at < end);
};

const PICKER_SCOPE_RING_RULE_RE =
	/html \[data-quick-picker="model"\] \[data-picker-provider\]:focus-visible,\s*html \[data-quick-picker="model"\] \[data-picker-scope\]:focus-visible \{\s*outline-offset: -2px;\s*\}/;
const INERT_OUTLINE_OFFSET_UTILITY_RE =
	/focus-visible:outline-offset-\[-1\.5px\]/;
const DETAIL_PRICE_WORD_RE = /price/;
const DETAIL_VISIBLE_HIDDEN_RE =
	/aria-hidden=\{modelDetailSr \? true : undefined\}/;
const DETAIL_LINE_WIRING_RE =
	/pickerModelDetailLine\(modelDetailOption, hasVisibleRows\)/;
const RAIL_WIDTH_WIRING_RE = /modelRailWidthClass\(modelRailItems\.length\)/;

test("the picker's inset focus ring is unlayered, and no site trusts a layered offset utility", () => {
	const css = source("styles/index.css");
	const match = css.match(PICKER_SCOPE_RING_RULE_RE);
	assert.ok(
		match,
		"one unlayered rule insets the rail button's and the scope button's ring by the ring's own 2px",
	);
	assert.ok(
		!insideAnyLayer(css, match.index),
		"the rule sits outside every @layer block: a layered declaration would lose to the global `html :focus-visible { outline-offset: 2px }` whatever its specificity, which is exactly how the ring was clipped",
	);
	for (const rel of [
		"features/chat/pickers/picker-host.tsx",
		"features/chat/pickers/destination-pickers.tsx",
	]) {
		assert.doesNotMatch(
			source(rel),
			INERT_OUTLINE_OFFSET_UTILITY_RE,
			`${rel} carries no layered outline-offset utility (it never applied)`,
		);
	}
});

test("the model detail line follows the footer's zero-row rule (R-MINOR-1)", () => {
	const option = (model) => ({
		value: "p",
		label: "Model",
		model: { provider: "p", providerName: "P", ...model },
	});
	assert.equal(
		pickerModelDetailLine(undefined, false).text,
		"Esc closes",
		"with no visible row there is nothing to move through, so the line names only what still works - the footer's rule",
	);
	assert.equal(pickerModelDetailLine(undefined, false).sr, null);
	assert.equal(
		pickerModelDetailLine(option({}), true).text,
		"Arrows move, Enter picks, Esc closes",
		"a visible row with no facts keeps the arrows hint",
	);
	const facts = pickerModelDetailLine(
		option({ window: "1m", price: "$0.3/1.2" }),
		true,
	);
	assert.equal(facts.text, "Context window: 1m · $0.3/1.2 per 1M tokens");
	assert.match(facts.sr ?? "", DETAIL_PRICE_WORD_RE);
	const host = source("features/chat/pickers/picker-host.tsx");
	assert.match(
		host,
		DETAIL_VISIBLE_HIDDEN_RE,
		"the visible abbreviation is hidden from AT whenever the sr sentence replaces it",
	);
	assert.match(
		host,
		DETAIL_LINE_WIRING_RE,
		"the wiring feeds the rule the same visible-row truth the footer uses",
	);
});

test("a scrolling provider rail widens past the scrollbar gutter (D-D2)", () => {
	assert.equal(
		modelRailWidthClass(5),
		"w-[140px]",
		"the standard five-provider rail keeps its 140px box",
	);
	assert.equal(modelRailWidthClass(8), "w-[140px]");
	assert.equal(
		modelRailWidthClass(9),
		"w-[148px]",
		"from the ninth provider the rail carries 140px of label beside its 8px scrollbar gutter",
	);
	assert.equal(modelRailWidthClass(13), "w-[148px]");
	const host = source("features/chat/pickers/picker-host.tsx");
	assert.match(host, RAIL_WIDTH_WIRING_RE);
});
