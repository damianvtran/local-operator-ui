/**
 * The provider grid's three presentation rules, asserted rather than restated.
 *
 * Code round 1 (R1-2) found that this diff introduced rules nothing could
 * regress-detect: the pin, the query rule, and the step's panel measure. All
 * three are cheap to check in the harness the repo already has
 * (`backend-error-surfaces.test.mjs` renders the real `ProviderGrid` against a
 * real `QueryClient`), so they are checked here.
 *
 * WHAT THIS FILE CANNOT SEE, stated so a green run is not read as more than it
 * is: this is `renderToStaticMarkup` with no DOM, so there is no typing and no
 * focus. A state a reader reaches by typing cannot be rendered into existence
 * here, which is why the filter and the pin are asserted as the exported rules
 * the component calls, and why the cue's behaviour under a query is asserted as
 * a PREDICATE whose inputs are `(providerId, recommendedId)` -- neither of which
 * is the query. The two states that are simply unreachable at this level are
 * carried by frames instead: `search-recommended` (the cue still present in a
 * filtered list) and `signed-in` (no cue over an existing credential). Focus
 * restoration is measured live by the UX round, not here.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

import { withAbsentLocale } from "./i18n/absent-locale.mjs";

const bundle = await build({
	stdin: {
		contents: `
			import { createElement } from "react";
			import { renderToStaticMarkup } from "react-dom/server";
			import { QueryClientProvider } from "@tanstack/react-query";
			import {
				ProviderGrid,
				recommendedProvider,
				showsRecommendedCue,
				visibleProviders,
			} from "./src/renderer/src/features/providers/provider-grid";
			export { QueryClient } from "@tanstack/react-query";
			export { desktopKeys } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";
			export { ONBOARDING_COLUMN_WIDTH } from "./src/renderer/src/features/onboarding/components/onboarding-layout";
			export { OnboardingStep } from "./src/renderer/src/shared/store/onboarding-store";
			export { recommendedProvider, showsRecommendedCue, visibleProviders };
			export { moreProvidersSummary } from "./src/renderer/src/features/providers/provider-catalog";
			export { STAGE_PROVIDER_IDS } from "./src/renderer/src/features/onboarding/components/steps/connect-provider-step";
			export { PROVIDER_DIALOG_GROUP_ORDER, methodName, GROUP_HEADINGS } from "./src/renderer/src/features/providers/provider-catalog";
			export { t, setLocale, registerCatalogue, clearRegisteredCatalogues, currentLocale } from "./src/i18n";

			export const renderProviderGrid = (client) =>
				renderToStaticMarkup(
					createElement(
						QueryClientProvider,
						{ client },
						createElement(ProviderGrid, {}),
					),
				);

			/*
			 * The onboarding shape, with its "More providers" disclosure forced OPEN.
			 * focusGroup is what defaultOpen reads, and Disclosure MOUNTS its content
			 * on open (shared/components/ui/disclosure.tsx), so without it the blocks
			 * behind the trigger are not in the markup at all and every assertion
			 * about them would pass vacuously. (No backticks in this string: it is a
			 * template literal, and one would end it.)
			 */
			export const renderProviderGridFeatured = (client) =>
				renderToStaticMarkup(
					createElement(
						QueryClientProvider,
						{ client },
						createElement(ProviderGrid, {
							featuredOnly: true,
							focusGroup: "local",
						}),
					),
				);

			export const renderProviderGridStageRest = (client, exclude) =>
				renderToStaticMarkup(
					createElement(
						QueryClientProvider,
						{ client },
						createElement(ProviderGrid, {
							context: "dialog",
							featuredOnly: true,
							restOnly: true,
							exclude,
						}),
					),
				);
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	/*
	 * Shared with this file's own imports rather than bundled twice: two copies
	 * give the component a different QueryClient context than the one seeded
	 * below, and every render would report a fresh pending query and paint the
	 * loading branch.
	 */
	external: [
		"react",
		"react-dom",
		"react-dom/server",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	loader: { ".css": "empty" },
	jsx: "automatic",
	/*
	 * The modules this file imports resolve
	 * `@shared/config` on the way, and `load-config.ts` reads
	 * `import.meta.env` -- a Vite-only global, undefined in Node, where
	 * `Object.entries(undefined)` throws at module load rather than at an
	 * assertion. Supplying it is not a stub of that module: the real config code
	 * runs, validating the same keys a dev build validates. The URL is the one
	 * `dev` exports, and every other VITE_ key in the schema has a default.
	 */
	define: {
		"import.meta.env": JSON.stringify({
			VITE_LOCAL_OPERATOR_API_URL: "http://127.0.0.1:8080",
			VITE_RADIENT_SERVER_BASE_URL: "https://server.radient.ai",
			VITE_RADIENT_CLIENT_ID: "local-operator",
		}),
	},
	write: false,
});

// A real file rather than a data: URL: React DOM's server build resolves its own
// CJS entry at import time, which a data: URL has no base path for.
const bundlePath = new URL("._provider-grid-pin.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);

// The bridge the hook reads through. The census below is seeded into the query
// cache instead of being fetched, so the queryFn never runs; the stub exists
// because the renderer picks its HTTP branch without it, and that branch is not
// the code that ships.
globalThis.window = {
	api: {
		desktop: {
			request: async () => ({ status: 200, body: { providers: [] } }),
		},
	},
};

const {
	QueryClient,
	desktopKeys,
	renderProviderGrid,
	renderProviderGridFeatured,
	renderProviderGridStageRest,
	recommendedProvider,
	showsRecommendedCue,
	visibleProviders,
	moreProvidersSummary,
	PROVIDER_DIALOG_GROUP_ORDER,
	ONBOARDING_COLUMN_WIDTH,
	OnboardingStep,
	t,
	setLocale,
	registerCatalogue,
	clearRegisteredCatalogues,
	currentLocale,
	methodName,
	GROUP_HEADINGS,
} = await import(bundlePath.href);
setLocale("en");
await unlink(bundlePath);

/**
 * A census in the registry's shape (`DesktopProvider`, `shared/desktop-contract.ts`),
 * with the recommended row deliberately NOT first -- the order the real registry
 * ships is `radient` 15th of 18 -- and one row whose `search_aliases` are what a
 * search matches on.
 */
const method = (id, methodId, label, kind) => ({
	id,
	method_id: methodId,
	label,
	kind,
	requires_secret_input: kind === "api_key",
	paste_fallback: false,
});

const row = (id, name, searchAliases, authMethods) => ({
	id,
	name,
	storage_id: id,
	search_aliases: searchAliases,
	auth_methods: authMethods,
	local: false,
	credential_optional: false,
	has_credential: false,
	configured: false,
	stored_credentials: 0,
	base_url: null,
});

const census = (overrides = {}) => [
	row(
		"openai",
		"OpenAI (ChatGPT Plus/Pro)",
		["codex"],
		[method("openai", "openai-key", "API key", "api_key")],
	),
	row(
		"anthropic",
		"Anthropic (Claude)",
		[],
		[method("anthropic", "anthropic-key", "API key", "api_key")],
	),
	{
		...row(
			"radient",
			"Radient",
			["radient-oauth", "radient-api-key"],
			[
				method("radient", "radient-oauth", "Sign in with Radient", "browser"),
				method("radient", "radient-api-key", "Radient Pass key", "api_key"),
			],
		),
		...overrides,
	},
];

const ids = (rows) => rows.map((provider) => provider.id);

/** The markup the grid paints for one census, without a DOM and without a fetch. */
function render(rows) {
	return paint(rows, renderProviderGrid);
}

/**
 * The same census in the onboarding shape, with its "More providers" disclosure
 * forced OPEN.
 *
 * `focusGroup` is what `defaultOpen` reads, and `Disclosure` MOUNTS its content
 * on open (`shared/components/ui/disclosure.tsx`), so a closed trigger leaves the
 * blocks behind it out of the markup entirely -- and every assertion about them
 * would then pass vacuously. Sharing `paint` rather than a second seeder is the
 * point: a second copy of the capability seeding is how one of them silently
 * stops matching the grid's own gate.
 */
function renderFeatured(rows) {
	return paint(rows, renderProviderGridFeatured);
}

/** One seeded client, painted by whichever shape the case is about. */
function paint(rows, shape) {
	const client = new QueryClient({
		defaultOptions: {
			queries: {
				staleTime: Number.POSITIVE_INFINITY,
				/*
				 * The grid now observes the (disabled) verdict query, which a static
				 * render leaves with no observer and so schedules for removal after
				 * the default five minutes -- a live timer that held this file open
				 * for 300 s after its last assertion (measured).
				 */
				gcTime: Number.POSITIVE_INFINITY,
			},
		},
	});
	client.setQueryData(desktopKeys.providers, rows);
	/*
	 * The grid holds its card list until the Radient login verdict can answer
	 * (`provider-grid.tsx`, the verdict's mount gate), and that read is gated on
	 * the capability answer. A static render never fetches, so the answer is
	 * seeded: a paired runtime WITHOUT `tunnel`, which issues no verdict read and
	 * leaves every chip to the census -- the premise every case here is about.
	 */
	client.setQueryData(desktopKeys.capabilities, {
		desktop_available: true,
		features: {},
	});
	return shape(client);
}

test("the unfiltered list is registry order with the recommendation pinned first", () => {
	const rows = census();
	assert.deepEqual(
		ids(visibleProviders(rows, "", "radient")),
		["radient", "openai", "anthropic"],
		"the pin moves one row and leaves the rest in registry order",
	);
	// A query is the reader's own instruction: registry order, no pin.
	assert.deepEqual(
		ids(visibleProviders(rows, "a", "radient")),
		["openai", "anthropic", "radient"],
		"a filtered list is registry order, so the pinned row stays where the census put it",
	);
	assert.deepEqual(
		ids(visibleProviders(rows, "codex", "radient")),
		["openai"],
		"the filter still matches `search_aliases`",
	);
	assert.deepEqual(
		ids(visibleProviders(rows, "zzz", "radient")),
		[],
		"a query that matches nothing leaves the grid its empty state",
	);
});

test("the cue travels with the provider, so a query cannot switch it off", () => {
	/*
	 * The rule UX round 1 measured the absence of (U2): `rad` narrowed the list
	 * to the one row the promotion is about and the cue was gone. The cue's
	 * inputs are the row's id and the recommended id, and the recommended id
	 * comes from `recommendedProvider(rows)` -- the census, never the query --
	 * so a filtered list keeps it. A query that excludes the row entirely is the
	 * only way the cue disappears with it.
	 */
	assert.equal(showsRecommendedCue("radient", "radient"), true);
	assert.equal(showsRecommendedCue("openai", "radient"), false);
	assert.equal(showsRecommendedCue("radient", null), false);
	assert.ok(
		visibleProviders(census(), "rad", "radient").some(
			(provider) => provider.id === "radient",
		),
		"the row the promotion is about survives its own query",
	);
});

test("first-run advice stops at the credential, on both surfaces", () => {
	assert.equal(recommendedProvider(census())?.id, "radient");
	/*
	 * The state UX round 1 inferred (U3) and the code round could not find a
	 * frame for (R1-6): a stored credential. "Recommended" over a sign-in the
	 * reader has already done argues for a decision they have made, so neither
	 * the pin nor the cue applies -- measured in the markup below, whose first
	 * card is the registry's first row.
	 */
	const signedIn = census({ has_credential: true, configured: true });
	assert.equal(recommendedProvider(signedIn), null);
	assert.deepEqual(
		ids(
			visibleProviders(signedIn, "", recommendedProvider(signedIn)?.id ?? null),
		),
		["openai", "anthropic", "radient"],
	);
	assert.equal(
		recommendedProvider(census({ configured: true, has_credential: false })),
		null,
		"an environment credential counts as signed in too",
	);
});

test("the rendered grid carries the cue, the reason, and the rig's hooks", () => {
	const html = render(census());
	assert.match(html, /Recommended/);
	// The reason states what the sign-in gives (onboarding audit U1), and stays
	// true of a row that also offers a key: it claims the sign-in path only.
	assert.match(
		html,
		/One browser sign-in for many models\. No subscription or API key needed\./,
	);
	// The two hooks `provider-setup.stories.tsx` measures through. A frame rig
	// that loses them prints `absent` rather than failing, so they are pinned.
	assert.match(html, /data-provider-grid=""/);
	assert.equal(
		html.indexOf('data-provider-id="radient"') <
			html.indexOf('data-provider-id="openai"'),
		true,
	);
});

test("the shipped model census, its aliases and search services resolve to local PNGs", async () => {
	// The component bundle above is emitted under scripts/, so import the actual
	// registry here to resolve artwork relative to the module Vite builds.
	const { providerLogo } = await import(
		"../src/renderer/src/assets/provider-logos/index.ts"
	);
	const directory = new URL(
		"../src/renderer/src/assets/provider-logos/",
		import.meta.url,
	);
	const checkLogo = (id) => {
		const url = providerLogo(id);
		assert.ok(url?.startsWith(directory.href), id);
		const file = readFileSync(new URL(url));
		assert.equal(file.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", id);
		return url;
	};
	for (const { id, storage_id, search_aliases } of JSON.parse(
		readFileSync("scripts/fixtures/auth-providers-first-run.json", "utf8"),
	).providers) {
		const mark = checkLogo(id);
		assert.equal(providerLogo(storage_id), mark);
		assert.equal(providerLogo(`${id}:api-key`), mark);
		for (const alias of search_aliases) {
			// These describe multiple local runtimes, not one service. Vertex
			// has a Google Cloud mark distinct from the consumer Google one.
			if (alias === "local" || alias === "self-hosted")
				assert.equal(providerLogo(alias), undefined);
			else if (alias === "vertex") checkLogo(alias);
			else assert.equal(providerLogo(alias), mark, alias);
		}
	}
	for (const id of [
		"serpapi",
		"tavily",
		"brave",
		"exa",
		"parallel",
		"perplexity",
		"keenable",
	]) {
		assert.equal(checkLogo(id), new URL(`${id}.png`, directory).href);
	}
	assert.equal(providerLogo("my-private-provider"), undefined);
	const orMark = checkLogo("openrouter");
	for (const alias of [
		"openrouter-key",
		"openrouter:api-key",
		"openrouter-api-key",
	]) {
		assert.equal(checkLogo(alias), orMark, alias);
	}
	const kimiMark = checkLogo("kimi");
	for (const alias of [
		"kimi-wechat",
		"kimi:api-key",
		"kimi-key",
		"kimi-code",
	]) {
		assert.equal(checkLogo(alias), kimiMark, alias);
	}
});

test("connected and available providers use decorative local logos, including onboarding", () => {
	const rows = [
		...census(),
		...[
			["mistral", "Mistral"],
			["google", "Google"],
			["custom-test", "Custom test"],
		].map(([id, name]) =>
			row(id, name, [], [method(id, `${id}-key`, "API key", "api_key")]),
		),
	];
	const images = new Map();
	for (const html of [
		render(rows),
		render(rows.map((r) => ({ ...r, has_credential: true, configured: true }))),
		renderFeatured(rows),
	]) {
		const doc = JSDOM.fragment(html);
		for (const { id } of rows) {
			const item = doc.querySelector(`[data-provider-id="${id}"]`);
			assert.ok(item, id);
			const img = item.querySelector("img");
			if (id === "custom-test") {
				assert.equal(img, null);
				assert.equal(
					item.querySelector('[aria-hidden="true"]').textContent,
					"CT",
				);
				continue;
			}
			assert.ok(img?.getAttribute("src"), `${id} needs its own mark`);
			assert.equal(
				img.getAttribute("alt"),
				"",
				"the adjacent name is already spoken",
			);
			assert.ok(img.closest('[aria-hidden="true"]'));
			if (images.has(id)) assert.equal(img.src, images.get(id));
			images.set(id, img.src);
		}
	}
	assert.equal(new Set(images.values()).size, rows.length - 1);
});

test("the signed-in census renders no cue anywhere", () => {
	const html = render(census({ has_credential: true, configured: true }));
	assert.doesNotMatch(html, /Recommended/);
	assert.doesNotMatch(html, /Nothing to paste/);
	/*
	 * A signed-in row now leads the page in the "Connected" block (design audit
	 * D3: Radient "Signed in" was card 15 of 18, below the fold). So it renders
	 * BEFORE the rows still to add -- and it is no longer a row to add at all.
	 */
	assert.match(html, />Connected</);
	assert.equal(
		html.indexOf('data-provider-id="radient"') <
			html.indexOf('data-provider-id="openai"'),
		true,
	);
	assert.equal(html.split('data-provider-id="radient"').length - 1, 1);
});

/**
 * The number of rows a static render paints for one provider.
 *
 * `data-provider-id` is on the row itself, one per row, so this counts ROWS
 * rather than mentions: a string that repeats elsewhere in the markup cannot
 * move it.
 */
const rowCount = (html, id) =>
	html.split(`data-provider-id="${id}"`).length - 1;

test("the shortcut rows are not repeated behind 'More providers'", () => {
	/*
	 * The step's contract ("four featured rows ... with the rest behind 'More
	 * providers'", `connect-provider-step.tsx`) against what the disclosure
	 * painted: `addRowsByGroup` excludes only CONNECTED rows, so on a first-run
	 * census the four suggested rows came back a second time inside their own
	 * groups -- Radient twice, each copy carrying the "Recommended" cue and the
	 * accent primary, which is the two-accent-primaries-in-one-dialog shape design
	 * round 1 removed (D2). Measured on the shipped census: 22 rows for 18
	 * providers.
	 */
	const local = {
		...row("ollama", "Ollama", ["local", "self-hosted"], []),
		local: true,
		credential_optional: true,
	};
	const html = renderFeatured([...census(), local]);
	for (const id of ["radient", "openai", "anthropic"]) {
		assert.equal(rowCount(html, id), 1, `${id} is painted exactly once`);
	}
	// The non-featured row is still there, in its own group: the exclusion must
	// remove the repeats without emptying the disclosure.
	assert.equal(rowCount(html, "ollama"), 1);
	assert.match(html, /Run models on this computer/);
	assert.match(html, /aria-label="Search providers"/);
});

test("U7: suggested rows are titled Claude and ChatGPT; the same rows elsewhere keep the brand", () => {
	/*
	 * The row's own title, read from the rendered markup: the `text-body` span
	 * inside the row, which is what a reader sees beside the tile. The intro
	 * above the list says "Already pay for Claude or ChatGPT?", so a suggested
	 * row titled "Anthropic" is a name the question never used.
	 */
	const titleOf = (html, id) => {
		const start = html.indexOf(`data-provider-id="${id}"`);
		assert.notEqual(start, -1, `${id} row is painted`);
		const match = html.slice(start).match(/text-body text-ink">([^<]+)</);
		return match?.[1];
	};
	const onboarding = renderFeatured(census());
	assert.equal(titleOf(onboarding, "anthropic"), "Claude");
	assert.equal(titleOf(onboarding, "openai"), "ChatGPT");
	assert.equal(titleOf(onboarding, "radient"), "Radient");
	// The row action's accessible name follows the visible title.
	assert.match(onboarding, /aria-label="[^"]*Claude[^"]*"/);
	assert.doesNotMatch(onboarding, /aria-label="[^"]*Anthropic[^"]*"/);

	// The settings shape has no suggested block: its rows name the provider.
	const settings = render(census());
	assert.equal(titleOf(settings, "anthropic"), "Anthropic");
	assert.equal(titleOf(settings, "openai"), "OpenAI");
});

test("a 'More providers' trigger with nothing behind it is not rendered", () => {
	/*
	 * A census that is only the shortcut rows has no "rest", and an open panel
	 * whose whole content is a search field over an empty list is the shape that
	 * reads as broken.
	 *
	 * TWO CASES REACH THIS RULE, and the second is why it is stated in terms of
	 * the rest rather than of the census size (code round 1, P3): a short census
	 * (the four-row screen, where scanning costs less than typing), and a LARGE
	 * census whose every non-featured row is already connected -- a returning
	 * user's fifteen-row list. In the second the rule hides no row: all of them
	 * are on screen, in the Connected block, and `addRowsByGroup` has already
	 * excluded them, so a trigger here would open onto nothing rather than onto
	 * something. That is the difference from the threshold gate this field used to
	 * carry, which hid rows a reader was looking for.
	 */
	const html = renderFeatured(census());
	assert.equal(html.split("More providers").length - 1, 0);
	assert.doesNotMatch(html, /Search providers/);
	// And the rows themselves still paint: the trigger is the only thing gone.
	for (const id of ["radient", "openai", "anthropic"]) {
		assert.equal(rowCount(html, id), 1);
	}
});

test("every step takes the same column measure, and it is clamped", () => {
	/*
	 * Design round 1's D6, carried into the full-window stage: one measure for the
	 * whole flow, so pressing Continue never moves the header or the track. The
	 * stage lays every step out in ONE 30rem column (spec § 2.1) - there is no
	 * per-step map any more for a later step to widen - and `min(..., 100%)` keeps
	 * it inside the stage's own 32px gutters at the 800px minimum window.
	 */
	assert.equal(ONBOARDING_COLUMN_WIDTH, "w-[min(30rem,100%)]");
});

/*
 * ---------------------------------------------------------------- round 4 pins
 *
 * The Connected row's panel, its claim and the panel's own words, pinned by SHAPE.
 * These four are one decision each, and the state they live in -- an open Connected
 * row whose verdict is a refusal -- had no rendered evidence at all until the story
 * beside them was added (review round 4 R4-M2). A shape pin is what fails when the
 * decision is reverted; the pixels are the frames' business.
 */
/**
 * The claim line's `className` expression, sliced out of the grid's source.
 *
 * A pin on the WHOLE expression rather than a window around a keyword: the previous
 * version's forty-character distance check passed for a rewrite that reintroduced the
 * bug it was written for (review round 5, R5-m2).
 */
const claimInk = (source) => {
	const start = source.indexOf("className={`truncate text-meta");
	assert.ok(
		start >= 0,
		"the claim's own className expression must exist for this pin to mean anything",
	);
	const end = source.indexOf("}`}", start);
	assert.ok(end > start, "and it must be closed");
	return source.slice(start, end);
};

const stripComments = (path) =>
	readFileSync(path, "utf8")
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const GRID_SOURCE = "src/renderer/src/features/providers/provider-grid.tsx";
const DETAIL_SOURCE = "src/renderer/src/features/providers/provider-detail.tsx";

test("an open Connected row can be closed where it stands: the item toggles, and Escape works", () => {
	const grid = stripComments(GRID_SOURCE);
	/*
	 * U15/R4-M1: the only open/close toggle in this grid lived in `addRow`, so a
	 * Connected row's panel could not be dismissed in place -- Escape did nothing and
	 * the only exit was navigating away and back, from a state this PR's own
	 * "Sign-in expired -- run /login <provider>" advice reaches.
	 */
	assert.match(
		grid,
		/onSelect=\{\(\) => toggle\(provider\.id\)\}/,
		"the Connected row's item must toggle the panel it opened",
	);
	assert.match(
		grid,
		/open\s*\n?\s*\?\s*t\("ui\.providers\.provider_grid\.close"\)/,
		'and say "Close" while the panel is open, as every add row does',
	);
	/*
	 * A press another surface handled is still left alone - EXCEPT the
	 * settings dialog's own `preventDefault`: Radix calls it in the capture
	 * phase to keep the dialog open because this panel owns the press, so
	 * inside the dialog it cannot mean "handled elsewhere".
	 */
	assert.match(
		grid,
		/if \(event\.defaultPrevented && !inSettingsDialog\) return;/,
		"Escape must close the open panel, without stealing it from an open menu",
	);
	assert.match(
		grid,
		/owner && !owner\.hasAttribute\("data-settings-dialog"\)/,
		"a menu, listbox or other dialog still keeps its own Escape",
	);
});

test("the sign-out confirm hands focus back to the row's own control", () => {
	const grid = stripComments(GRID_SOURCE);
	/*
	 * U18/Q2: the confirm replaced the row's control, so when it closed focus fell to
	 * `<body>` -- a keyboard user dropped at the top of the page they had just
	 * changed. Both exits carry the row's place back.
	 */
	const signOut = grid.slice(grid.indexOf("const signOut = async"));
	assert.match(
		signOut.slice(0, 1200),
		/setFocusRow\(provider\.id\)/,
		"the sign-out arm must return focus to the row",
	);
	assert.match(
		grid,
		/setConfirmSignOut\(null\);\s*\n\s*setFocusRow\(provider\.id\);/,
		'the "Keep" arm must return focus to the row too',
	);
});

test("the row's claim carries its tone, and the panel does not repeat the claim", () => {
	const grid = stripComments(GRID_SOURCE);
	const detail = stripComments(DETAIL_SOURCE);
	/*
	 * D14/R4-m3/U16: the row's claim was one ink for every verdict -- so a dead
	 * sign-in looked like a healthy one while the tone survived only in the panel's
	 * badge -- and the panel then printed the same sentence 40 px below the row that
	 * already said it.
	 */
	assert.match(
		grid,
		/data-claim-tone=\{readiness\?\.tone\}/,
		"the claim must publish the tone a rig (and this pin) can read",
	);
	assert.match(
		grid,
		/readiness\?\.tone === "attention"[\s\S]{0,80}?"text-warning"/,
		"a refusal must not be painted in the row's ordinary ink",
	);
	/*
	 * AND NOTHING ELSE TAKES AN INK. The first version of this line painted
	 * `text-success` for every other verdict, and `loginClaim` answers `working` for
	 * every provider that is not Radient -- so all 18 healthy rows went green, which
	 * moved 3.9% of the `providers-connected` frame's pixels against a sibling capture
	 * of the pre-round-4 tree. The refusal is the only tone that says something here.
	 */
	/*
	 * THE WHOLE EXPRESSION, not a window beside it. The first version of this pin
	 * matched `"text-success"` within forty characters of an unrelated anchor, so a
	 * behaviourally identical rewrite of the very line D14 warns about passed the suite
	 * (review round 5, R5-m2). This slices the className expression out of the source
	 * and asserts what it may and may not contain.
	 */
	const ink = claimInk(grid);
	assert.match(
		ink,
		/attention[\s\S]*?"text-warning"/,
		"a refusal must not be painted in the row's ordinary ink",
	);
	assert.match(
		ink,
		/"text-ink-muted"/,
		"every other verdict stays in the row's ordinary register",
	);
	assert.doesNotMatch(
		ink,
		/text-success/,
		"and nothing on this line may spend the success ink: `loginClaim` answers `working` for every provider that is not Radient, so a success ink here paints every healthy row green (the regression this round's evidence caught)",
	);
	assert.doesNotMatch(
		detail,
		/<Badge variant=\{readiness\.tone\}/,
		"the panel must not restate the row's claim as a badge",
	);
	assert.match(
		detail,
		/readiness\?\.group === "Needs sign-in"/,
		"the panel must state a refusal it can see, where its controls are",
	);
	assert.match(
		grid,
		/readiness=\{readiness\}/,
		"the row's verdict must be handed to the panel, so the pair cannot disagree (Q4-2)",
	);
});

test("an open panel is visible on the control that opened it, and focus has somewhere to land", () => {
	const grid = stripComments(GRID_SOURCE);
	/*
	 * D1: every add row shows a bordered "Close" in this slot while its panel is open,
	 * and the Connected row -- whose only control is the overflow menu -- said nothing:
	 * the state was in `aria-expanded` alone, which a sighted user cannot read. D1 also
	 * asked for a frame of that state; the swept story `panel-refused-verdict` is it.
	 */
	const trigger = grid.slice(
		grid.indexOf('"ui.providers.provider_grid.manage"') - 900,
		grid.indexOf('"ui.providers.provider_grid.manage"'),
	);
	assert.match(
		trigger,
		/aria-expanded=\{open\}/,
		"the overflow trigger must publish whether its panel is open",
	);
	assert.match(
		trigger,
		/*
		 * The FILL and the INK are one state: the ink on `borderControl` is what
		 * this pair is measured at in `contrast-contract.mjs`'s GRAPHICS row, so a
		 * later hand that keeps the fill and drops the step fails here (design
		 * round 6, D1 -- the state shipped once with `text-ink-muted` on it).
		 */
		/className=\{\s*open \? "bg-control text-on-accent" : undefined,?\s*\}/,
		"and show it: the fill is the colour step a hover takes, held while open",
	);
	/*
	 * U20: the focus pass restores the user's place to "the row's own control", and the
	 * destructive arm had nowhere to land because the row the user just signed out of is
	 * an ADD row -- which never registered its control, and the settings surface has no
	 * search field for the old fallback. Both halves are pinned: the registration, and
	 * the container as the last resort.
	 */
	const addRow = grid.slice(
		grid.indexOf("const addRow ="),
		grid.indexOf("const connectedRow ="),
	);
	assert.match(
		addRow,
		/rowButtons\.current\.set\(provider\.id, element\)/,
		"an add row must register its own control, or a sign-out drops focus on <body>",
	);
	/*
	 * AND EVERY CANDIDATE HAS TO STILL BE IN THE DOCUMENT. The destructive arm sets this
	 * intent in the same tick as the refetch that moves the row out of the Connected
	 * list, so the registered element is the OLD row's control -- unmounted, truthy, and
	 * `focus()` on it does nothing. That is why the fallbacks alone still left focus on
	 * `<body>` (review round 6, minor; UX round 5, U20).
	 */
	assert.match(
		grid,
		/live\(rowButtons\.current\.get\(focusRow\)\) \?\?[\s\S]{0,200}?live\(gridRef\.current\)/,
		"the focus chain must skip detached targets, and the grid is the last resort",
	);
	assert.match(
		grid,
		/element\?\.isConnected \? element : null/,
		"which is what `live` decides",
	);
	assert.match(
		grid,
		/await queryClient\.invalidateQueries\(\{\s*queryKey: desktopKeys\.providers,?\s*\}\);/,
		"and the refetch is awaited, so the row has moved before the intent is read",
	);
	assert.match(
		grid,
		/ref=\{gridRef\}\s*\n?\s*tabIndex=\{-1\}/,
		"which requires the container to be focusable",
	);
});

test("the settled view's verdict reaches the API-key route too, and its sentence keeps its register", () => {
	const detail = stripComments(DETAIL_SOURCE);
	/*
	 * Review round 6's two minors: Radient offers an API key as well as a browser sign-in,
	 * so the key route's settled view can render under a credential the provider has
	 * stopped accepting -- it must take the same verdict object the flow's success view
	 * takes, or U19's contradiction survives one route over. And the fallback sentence has
	 * to follow the verdict's REGISTER: the refusal sentence was printed for the neutral
	 * arm, which made a claim the verdict did not.
	 */
	const verdicts = detail.match(/verdict=\{readiness\}/g) ?? [];
	assert.equal(
		verdicts.length,
		2,
		`both settled views must take the surface's verdict: ${verdicts.length}`,
	);
	assert.match(
		detail,
		/verdict\.tone === "attention"[\s\S]{0,220}?ui\.providers\.provider_detail\.is_no_longer_accepting_the_sign_in/,
		"the refusal register says the provider stopped accepting it",
	);
	assert.match(
		detail,
		/ui\.providers\.provider_detail\.this_app_could_not_confirm_the_sign/,
		"and the neutral register says the app could not confirm it",
	);
});

/*
 * "More providers" NAMES what is behind it (first-run onboarding, D11/U7), and
 * the name is derived from the rows - so it cannot promise a provider that is
 * not there or miscount the rest. Run against the SHIPPED first-run census
 * (`scripts/fixtures/auth-providers-first-run.json`, 18 rows), the same rows a
 * fresh install's dialog groups.
 */
test("the 'More providers' summary names the hidden rows and counts the rest exactly", async () => {
	const fixture = JSON.parse(
		readFileSync("scripts/fixtures/auth-providers-first-run.json", "utf8"),
	).providers;
	const featured = new Set(["radient", "anthropic", "openai", "google"]);
	const rest = { subscription: [], key: [], local: [] };
	for (const provider of fixture) {
		if (featured.has(provider.id)) continue;
		if (provider.local) rest.local.push(provider);
		else if (
			provider.auth_methods.some(
				(m) => m.kind === "browser" || m.kind === "device",
			)
		)
			rest.subscription.push(provider);
		else rest.key.push(provider);
	}
	const cloud = rest.subscription.length + rest.key.length;
	const summary = moreProvidersSummary(rest);
	// xAI and OpenRouter lead: the operator named them as must-stay-findable.
	assert.match(
		summary,
		/^More providers: xAI, OpenRouter, DeepSeek, local models and \d+ more$/,
	);
	assert.equal(Number(summary.match(/and (\d+) more$/)[1]), cloud - 3);
	/*
	 * AND THE NAMES FOLLOW THE RENDERED ORDER (design round 2, D8): the dialog
	 * leads with the local runtimes, so its trigger names them first instead of
	 * promising three brands that sit ~143 px below its own fold. The count does
	 * not move with the order - it is the cloud rows the disclosure holds beyond
	 * the names, whatever order they are painted in.
	 */
	const dialogSummary = moreProvidersSummary(rest, PROVIDER_DIALOG_GROUP_ORDER);
	assert.match(
		dialogSummary,
		/^More providers: local models, xAI, OpenRouter, DeepSeek and \d+ more$/,
	);
	assert.equal(
		Number(dialogSummary.match(/and (\d+) more$/)[1]),
		cloud - 3,
		"the count does not depend on the order",
	);
	// No local rows, no "local models"; nothing to name, the bare label.
	assert.doesNotMatch(
		moreProvidersSummary({ ...rest, local: [] }),
		/local models/,
	);
	assert.equal(
		moreProvidersSummary({ subscription: [], key: [], local: [] }),
		"More providers",
	);
	/*
	 * The featured rows render on the step and the disclosure carries the summary
	 * of the shape it is IN - the dialog, whose groups lead with the local
	 * runtimes. Asserting the PAGE order's string here would pin the very drift D8
	 * removed: the trigger and the rows it promises have to agree.
	 */
	const html = renderFeatured(fixture);
	for (const id of featured) assert.equal(rowCount(html, id), 1);
	assert.ok(
		html.includes(dialogSummary),
		"the dialog's trigger carries the summary of its own order",
	);
	assert.ok(
		!html.includes(`>${summary}<`),
		"the page's order must not be the one the dialog promises",
	);
});

/*
 * THE NAMES ARE JOINED WITH THE LOCALE'S SEPARATOR (i18n census N3). The list
 * used to be `parts.join(", ")`, so the Urdu onboarding read
 * "xAI, OpenRouter, DeepSeek" with Latin commas inside an Arabic-script
 * sentence, and the Chinese one with ASCII commas instead of "、". The
 * catalogue owns the "and"; the code owns only the separator, and English must
 * stay byte-identical.
 */
test("the 'More providers' names use the locale's list separator (en, ur, zh-CN)", () => {
	const fixture = JSON.parse(
		readFileSync("scripts/fixtures/auth-providers-first-run.json", "utf8"),
	).providers;
	const featured = new Set(["radient", "anthropic", "openai", "google"]);
	const rest = { subscription: [], key: [], local: [] };
	for (const provider of fixture) {
		if (featured.has(provider.id)) continue;
		if (provider.local) rest.local.push(provider);
		else if (
			provider.auth_methods.some(
				(m) => m.kind === "browser" || m.kind === "device",
			)
		)
			rest.subscription.push(provider);
		else rest.key.push(provider);
	}
	const named = { ...rest, local: [] };
	try {
		setLocale("en");
		assert.match(
			moreProvidersSummary(named),
			/^More providers: xAI, OpenRouter, DeepSeek and \d+ more$/,
		);
		setLocale("ur");
		const ur = moreProvidersSummary(named);
		assert.ok(ur.includes("xAI\u060C OpenRouter\u060C DeepSeek"), ur);
		assert.doesNotMatch(ur, /, /, `no Latin comma in Urdu: ${ur}`);
		setLocale("zh-CN");
		const zh = moreProvidersSummary(named);
		assert.ok(zh.includes("xAI\u3001OpenRouter\u3001DeepSeek"), zh);
		assert.doesNotMatch(zh, /, /, `no Latin comma in Chinese: ${zh}`);
	} finally {
		setLocale("en");
	}
});

// The shape pins above now follow typed keys; this pins the unchanged English promise too.
test("provider extraction preserves the pinned control and verdict copy", () => {
	const en = JSON.parse(
		readFileSync("src/i18n/catalogues/en/ui.providers.json", "utf8"),
	);
	assert.equal(en["ui.providers.provider_grid.close"], "Close");
	assert.equal(en["ui.providers.provider_grid.manage"], "Manage {brand}");
	assert.equal(
		en["ui.providers.provider_detail.is_no_longer_accepting_the_sign_in"],
		"{brand} is no longer accepting the sign-in stored on this machine.",
	);
	assert.equal(
		en["ui.providers.provider_detail.this_app_could_not_confirm_the_sign"],
		"This app could not confirm the sign-in stored on this machine for {brand}.",
	);
});

test("connected provider menu keeps the localized trigger name and a decorative icon", () => {
	const html = render(
		census().map((provider) => ({
			...provider,
			has_credential: true,
			configured: true,
		})),
	);
	assert.match(html, /aria-label="Manage Radient"/);
	assert.match(html, /class="[^"]*lucide-ellipsis[^"]*" aria-hidden="true"/);
	assert.doesNotMatch(html, /aria-hidden="Manage /);
});

// Runtime proof, not source-only: static provider rows must not freeze the startup locale.
test("provider labels refresh and missing namespaces keep English counts", () => {
	let restoreLocale = () => {};
	try {
		setLocale("en");
		assert.equal(
			methodName({ method_id: "anthropic", kind: "browser" }),
			"Claude subscription",
		);
		/*
		 * Synthetic locale: this arm proves per-key English fallback for ABSENT
		 * messages. Using `fr` coupled the assertion to what fr happened to ship;
		 * tranche 2 legitimately added these keys and expired that premise.
		 * `withAbsentLocale` is the shared form of that probe, so a future
		 * tranche cannot expire it again.
		 */
		restoreLocale = withAbsentLocale(
			{ currentLocale, setLocale, registerCatalogue },
			{
				"ui.providers.provider_catalog.claude_subscription":
					"Fixture subscription",
				"ui.providers.provider_catalog.use_a_subscription": "Fixture group",
			},
		);
		assert.equal(
			methodName({ method_id: "anthropic", kind: "browser" }),
			"Fixture subscription",
		);
		assert.equal(GROUP_HEADINGS.subscription, "Fixture group");
		for (const minutes of [0, 1, 21, 1000]) {
			assert.equal(
				t("ui.providers.provider_detail.code_expiry", { minutes }),
				`Code expires in ${minutes} min`,
			);
			assert.equal(
				t("ui.providers.provider_detail.link_expiry", { minutes }),
				`Link expires in ${minutes} min`,
			);
		}
	} finally {
		clearRegisteredCatalogues();
		restoreLocale();
	}
});

test("onboarding stage restOnly grid honours STAGE_PROVIDER_IDS so OpenRouter and Kimi never render twice", () => {
	const orRow = {
		...row(
			"openrouter",
			"OpenRouter",
			["or", "router"],
			[
				method("openrouter", "openrouter", "OpenRouter", "browser"),
				method(
					"openrouter-key",
					"openrouter-key",
					"OpenRouter (API key)",
					"api_key",
				),
			],
		),
		brand: "OpenRouter",
	};
	const kimiRow = {
		...row(
			"kimi",
			"Kimi (Moonshot)",
			["moonshot"],
			[
				method("kimi", "kimi", "Kimi (Moonshot)", "device"),
				method("kimi", "kimi:api-key", "API key", "api_key"),
			],
		),
		brand: "Kimi",
	};
	const dsRow = row(
		"deepseek",
		"DeepSeek",
		["ds"],
		[method("deepseek", "deepseek:api-key", "API key", "api_key")],
	);
	const localRow = {
		...row("ollama", "Ollama", ["local"], []),
		local: true,
		credential_optional: true,
	};
	const rows = [...census(), orRow, kimiRow, dsRow, localRow];
	const exclude = ["radient", "openrouter", "openai", "anthropic", "kimi"];
	const html = paint(rows, (client) =>
		renderProviderGridStageRest(client, exclude),
	);
	for (const id of exclude) {
		assert.equal(rowCount(html, id), 0, `${id} excluded from stage rest grid`);
	}
	// Negative control: without OpenRouter/Kimi in `exclude`, this same grid paints them.
	const control = paint(rows, (client) =>
		renderProviderGridStageRest(client, ["radient"]),
	);
	assert.equal(rowCount(control, "openrouter"), 1, "control paints OpenRouter");
	assert.equal(rowCount(control, "kimi"), 1, "control paints Kimi");
	// Unexcluded providers still render once, with their real brand logos.
	assert.equal(rowCount(html, "deepseek"), 1);
	assert.equal(rowCount(html, "ollama"), 1);
	for (const png of ["deepseek.png", "ollama.png"]) {
		assert.ok(html.includes(png), `rest grid renders ${png}`);
	}
	// Search finds OpenRouter and Kimi Code even when search_aliases are sparse.
	assert.deepEqual(
		visibleProviders(rows, "kimi code", null).map((r) => r.id),
		["kimi"],
	);
	assert.deepEqual(
		visibleProviders(rows, "open router", null).map((r) => r.id),
		["openrouter"],
	);

	// Settings Add rows for OpenRouter (not excluded): real logo, meta and action.
	const settingsHtml = paint(rows, (client) => renderProviderGrid(client));
	const orStart = settingsHtml.indexOf('data-provider-id="openrouter"');
	assert.ok(orStart >= 0, "OpenRouter present in settings add list");
	const orSlice = settingsHtml.slice(orStart, orStart + 2000);
	assert.ok(
		orSlice.includes("openrouter.png"),
		"OpenRouter logo PNG on Add row",
	);
	assert.ok(
		orSlice.includes("Sign in with your OpenRouter account"),
		"OpenRouter Add row names the OpenRouter account",
	);
});
