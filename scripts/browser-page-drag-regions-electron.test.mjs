/**
 * A tab page cannot make the app's window draggable - against the REAL runtime.
 *
 * THE REPORT THIS EXISTS FOR (operator, desktop 0.67.0): physical clicks inside
 * a browser tab did nothing, a double-click zoomed the window, the agent's CDP
 * clicks on the same tab still landed. The mechanism is Electron's: in a
 * `titleBarStyle: "hidden"` window every attached view's page contributes its
 * `app-region: drag` rects to the WINDOW's title-bar hit test
 * (`src/main/browser/page-drag-regions.ts` has the source lines). The host
 * tests cannot say anything about that - their views are fakes and no CSS is
 * ever cascaded - so this runs the SHIPPED function in the pinned Electron, on
 * pages that declare a region every way a page can, beside an unarmed control
 * view that shows the hazard is real before it shows the rule removes it.
 *
 * WHAT IT MEASURES, in two runs of one scenario:
 *
 *   - the region Electron HOLDS for a webContents, from Electron's own debug
 *     log - the only reader of it. This is the run that can see a STALE region:
 *     a tab whose pages all compute `none` and which is still title bar,
 *     because Electron never clears what an earlier document reported (review
 *     round 1, and the state that fits the report best);
 *   - the region a document DECLARES, computed from layout the way Blink
 *     collects it and Electron folds it (`drag-region-probe.mjs`), for the
 *     cascade rows the log cannot break down by element.
 *
 * Neither moves a pointer; the AppKit leg - that macOS turns a hit inside the
 * region into a window drag and a zoom - is the operator's observation and
 * Electron's code, not this run's.
 *
 * WHY IT IS NOT IN `pnpm test:desktop`: like the presence-page and
 * window-guards suites it boots Electron, which needs a display. Run it with
 * `pnpm test:browser-drag-regions`. It shows no window and takes no focus: one
 * `BrowserWindow({ show: false, focusable: false })`, no Dock tile, its own
 * user-data-dir. The host-free pins are in `browser-page-drag-regions.test.mjs`,
 * which test:desktop does run.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import electronPath from "electron";
import { build } from "esbuild";
// One spelling of the mock-keychain switch in the tree (the scan in
// chrome-keychain.test.mjs fails on a second): under a scratch HOME an Electron
// without it raises a Keychain prompt on the operator's desktop.
import { MOCK_KEYCHAIN_SWITCH } from "./chrome-keychain.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const scenario = join(here, "browser-page-drag-regions-electron-scenario.cjs");

const skip =
	process.platform === "linux" && !process.env.DISPLAY
		? "Electron needs a display and this runner has none"
		: undefined;

/** The scenario's views are 800x600; a full-page region is all of it. */
const VIEWPORT_AREA = 800 * 600;

/** Electron's draggable-region debug switch: one log line per region update. */
const REGION_LOG_ENV = "ELECTRON_DEBUG_DRAGGABLE_REGIONS";
/** A full-view region, as Electron's log prints its bounds. */
const FULL_VIEW = "0,0 800x600";
const EMPTY = { rects: 0, bounds: "0,0 0x0" };

let root;
let result;
let stored;

before(async () => {
	if (skip) return;
	root = mkdtempSync(join(tmpdir(), "lo-page-drag-regions-"));
	const bundlePath = join(root, "bundle.cjs");
	await build({
		stdin: {
			contents: [
				'export { keepPageOutOfWindowDragRegions, PAGE_DRAG_REGION_RESET_CSS, PAGE_RESTYLE_SOURCE } from "./src/main/browser/page-drag-regions";',
				'export { DRAG_REGION_PROBE_SOURCE } from "./scripts/drag-region-probe.mjs";',
			].join("\n"),
			resolveDir: repoRoot,
			loader: "ts",
		},
		bundle: true,
		platform: "node",
		format: "cjs",
		outfile: bundlePath,
		logLevel: "silent",
	});
	// The session variables this machine's other sessions use are NOT inherited:
	// the scenario gets a scratch HOME and nothing that names a live workspace.
	const baseEnv = {
		...Object.fromEntries(
			Object.entries(process.env).filter(
				([name]) =>
					!name.startsWith("CMUX_") &&
					!name.startsWith("LOP_") &&
					!name.startsWith("LOCAL_OPERATOR_") &&
					name !== "ELECTRON_RUN_AS_NODE" &&
					name !== REGION_LOG_ENV,
			),
		),
		HOME: join(root, "home"),
		PDR_BUNDLE: bundlePath,
		LOCAL_OPERATOR_UI_TELEMETRY: "off",
	};
	/** One run of the scenario in its own profile; resolves to its result. */
	const run = (name, extraEnv, extraArgs) => {
		const outPath = join(root, `${name}.json`);
		const env = { ...baseEnv, PDR_OUT: outPath, ...extraEnv };
		return new Promise((resolve, reject) => {
			const child = spawn(
				electronPath,
				[
					scenario,
					`--user-data-dir=${join(root, `profile-${name}`)}`,
					MOCK_KEYCHAIN_SWITCH,
					...extraArgs,
				],
				{ env, stdio: ["ignore", "pipe", "pipe"] },
			);
			let err = "";
			child.stderr.on("data", (chunk) => {
				err += chunk;
			});
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				reject(
					new Error(`the ${name} scenario timed out\n${err.slice(-2000)}`),
				);
			}, 120_000);
			child.on("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.on("exit", (code) => {
				clearTimeout(timer);
				if (code === 0) resolve(JSON.parse(readFileSync(outPath, "utf8")));
				else
					reject(
						new Error(
							`the ${name} scenario exited ${code}\n${err.slice(-2000)}`,
						),
					);
			});
		});
	};
	result = await run("declared", {}, []);
	// THE SECOND RUN READS WHAT ELECTRON HOLDS. Its debug log is the only reader
	// of a webContents' stored region; it goes to a file the scenario reads back
	// per step. The overlay the same switch owns is drawn only over a VISIBLE
	// window, and the scenario's windows are never shown.
	const logPath = join(root, "regions.log");
	stored = await run(
		"stored",
		{ PDR_MODE: "stored", PDR_LOG: logPath, [REGION_LOG_ENV]: "1" },
		["--enable-logging=file", `--log-file=${logPath}`],
	);
});

after(() => {
	if (root) rmSync(root, { recursive: true, force: true });
});

test("both scenario runs ran to the end", { skip }, () => {
	assert.deepEqual(result.errors, []);
	assert.deepEqual(stored.errors, []);
});

test(
	"ELECTRON'S STORED REGION: unarmed, a region outlives the document that declared it",
	{ skip },
	() => {
		// THE STATE THAT FITS THE REPORT, as 0.67.0 and 0.68.0 ship it: one page
		// with a drag body, then two pages that compute `none` everywhere - and
		// Electron still holds the first page's rect, because nothing clears it
		// and a document with no drag style sends nothing. If a future Electron
		// clears the region on navigation, THIS is the row that flips, and the
		// clearing half of the rule can be reconsidered.
		const { drag, plain, plain2, plainBody } = stored.unarmed;
		assert.deepEqual(drag.stored, { rects: 1, bounds: FULL_VIEW });
		assert.equal(plainBody, "none", "the page now showing declares nothing");
		for (const [name, later] of Object.entries({ plain, plain2 })) {
			assert.equal(later.updates, drag.updates, `${name}: no update at all`);
			assert.deepEqual(
				later.stored,
				{ rects: 1, bounds: FULL_VIEW },
				`${name}: the stale rect is still what Electron holds`,
			);
		}
	},
);

test(
	"ELECTRON'S STORED REGION: armed, every document leaves it empty",
	{ skip },
	() => {
		let updates = 0;
		for (const [path, row] of Object.entries(stored.armed)) {
			assert.deepEqual(row.stored, EMPTY, `${path}: stored region`);
			// One subtracting rect and nothing else: the root's.
			assert.deepEqual(
				row.lastReport,
				{ drag: 0, noDrag: 1 },
				`${path}: what the document reported last`,
			);
			// EVERY document reports - that is the clearing half. A document that
			// sent nothing would leave whatever the tab held before it.
			assert.ok(row.updates > updates, `${path}: this document reported`);
			updates = row.updates;
		}
		assert.deepEqual(Object.keys(stored.armed), [
			"/body-drag",
			"/plain",
			"/plain2",
			"/fixed-drag",
			"/hostile",
			"/csp",
			"/shadow-early",
		]);
	},
);

test(
	"ELECTRON'S STORED REGION: a sheet that lands after the document has gone still ends empty",
	{ skip },
	() => {
		// Review round 1, row R: the insert delivered late (a proxy over the
		// shipped function), an interstitial that reports a drag body and
		// redirects before the sheet can land. The region WAS stored - that is
		// what makes the row mean something - and the next document's own
		// report emptied it.
		const { afterRedirect, url, next } = stored.lateInsert;
		assert.equal(url, "/plain");
		assert.equal(
			afterRedirect.everHeldARegion,
			true,
			"the interstitial's region reached Electron: the race was lost",
		);
		assert.deepEqual(afterRedirect.stored, EMPTY);
		assert.deepEqual(next.stored, EMPTY);
	},
);

test(
	"ELECTRON'S STORED REGION: a tab that already holds one is emptied when it is armed",
	{ skip },
	() => {
		const { before, afterArming } = stored.armedLate;
		assert.deepEqual(before.plain.stored, { rects: 1, bounds: FULL_VIEW });
		assert.equal(before.plain.updates, before.drag.updates);
		// No navigation in between: the document already showing is treated.
		assert.deepEqual(afterArming.stored, EMPTY);
	},
);

test(
	"ELECTRON'S STORED REGION: a `javascript:` URL document, which commits nothing, is covered",
	{ skip },
	() => {
		const { commitOnly, shipped } = stored.javascriptUrl;
		for (const row of [commitOnly, shipped]) {
			assert.equal(row.text, "from a javascript: URL");
			// The whole reason for the second listener: no `did-navigate`.
			assert.deepEqual(row.events, ["dom-ready"]);
		}
		// With the commit listener alone (review round 1, MINOR-1) the new
		// document keeps its declaration and Electron stores its region.
		assert.equal(commitOnly.body, "drag");
		assert.equal(commitOnly.stored.rects, 1);
		assert.equal(shipped.body, "none");
		assert.deepEqual(shipped.stored, EMPTY);
	},
);

test(
	"ELECTRON'S STORED REGION: a renderer that died holding one is emptied by the reload",
	{ skip },
	() => {
		assert.deepEqual(stored.crash.before.stored, {
			rects: 1,
			bounds: FULL_VIEW,
		});
		assert.equal(stored.crash.body, "none");
		assert.deepEqual(stored.crash.afterReload.stored, EMPTY);
	},
);

test(
	"ELECTRON'S STORED REGION: the rule needs both halves - each alone fails one way",
	{ skip },
	() => {
		const { resetOnly, rootOnly, both } = stored.variants;
		for (const variant of [resetOnly, rootOnly, both])
			assert.deepEqual(variant.stale.stored, { rects: 1, bounds: FULL_VIEW });
		// `*` alone (what round 1 shipped): a page that declares nothing reports
		// nothing, so the stale region stays. (Its drag-page row is recorded but
		// not asserted: there the outcome follows the commit-to-insert race - a
		// document that computed `drag` before the sheet landed re-reports an
		// empty list afterwards, one that never did reports nothing. Measured
		// both ways across three runs.)
		assert.equal(resetOnly.plain.updates, resetOnly.stale.updates);
		assert.deepEqual(resetOnly.plain.stored, { rects: 1, bounds: FULL_VIEW });
		assert.equal(resetOnly.dragPageBody, "none");
		// `:root` alone: clears a stale region, and prevents nothing - an author
		// `drag` on `body` beats an inherited value. (It also reports one rect
		// per box: descendants inherit `no-drag`.)
		assert.deepEqual(rootOnly.plain.stored, EMPTY);
		assert.ok(rootOnly.plain.lastReport.noDrag > 1);
		assert.equal(rootOnly.dragPageBody, "drag");
		assert.deepEqual(rootOnly.dragPage.stored, {
			rects: 1,
			bounds: FULL_VIEW,
		});
		// Both: empty either way, from exactly one reported rect.
		for (const row of [both.plain, both.dragPage]) {
			assert.deepEqual(row.stored, EMPTY);
			assert.deepEqual(row.lastReport, { drag: 0, noDrag: 1 });
		}
		assert.equal(both.dragPageBody, "none");
	},
);

test(
	"an unarmed tab page that declares a drag region holds one: the hazard is real",
	{ skip },
	() => {
		// The control is what makes the zeros below mean something: the same
		// pages, the same probe, the same Electron, and the region is there.
		assert.equal(result.pages["/body-drag"].control.dragArea, VIEWPORT_AREA);
		assert.equal(result.pages["/fixed-drag"].control.dragArea, VIEWPORT_AREA);
		assert.equal(result.pages["/csp"].control.dragArea, VIEWPORT_AREA);
		assert.ok(
			result.pages["/hostile"].control.dragArea > 0,
			"the hostile page's rects are a region in the control",
		);
		// The pseudo-element's box is not measurable from script; the probe
		// counts it instead of pretending it measured it.
		assert.equal(result.pages["/hostile"].control.unmeasuredPseudoBoxes, 1);
	},
);

test(
	"an armed tab page claims nothing, and reports one subtracting rect",
	{ skip },
	() => {
		for (const [path, row] of Object.entries(result.pages)) {
			assert.equal(row.armed.dragArea, 0, `${path}: no draggable area`);
			assert.equal(row.armed.dragRects, 0, `${path}: no drag rect`);
			// The root's `no-drag` and nothing else - never one rect per box, which
			// `no-drag` on every element would cost. (This probe skips an empty box,
			// and `/fixed-drag`'s root is 0 px tall, all of its content being out of
			// flow; Electron's own log, in the stored-region rows above, shows every
			// document reporting exactly one.)
			assert.ok(row.armed.noDragRects <= 1, `${path}: at most the root's rect`);
			assert.equal(
				row.armed.unmeasuredPseudoBoxes,
				0,
				`${path}: no pseudo box`,
			);
		}
	},
);

test(
	"the rule outranks every way a page can declare the property",
	{ skip },
	() => {
		assert.deepEqual(result.hostileValues.control, {
			important: "drag",
			unprefixed: "drag",
			windowDrag: "drag",
			inline: "drag",
			pseudoBefore: "drag",
			shadow: "drag",
			standardSpelling: "drag",
		});
		assert.deepEqual(result.hostileValues.armed, {
			important: "none",
			unprefixed: "none",
			windowDrag: "none",
			inline: "none",
			pseudoBefore: "none",
			shadow: "none",
			standardSpelling: "none",
		});
	},
);

test(
	"the value inherits, which is why the rule is on every element",
	{ skip },
	() => {
		// If this ever reads `none` in the control, the property stopped
		// inheriting and the rule could shrink to the declaring elements - but
		// until then a reset on the root alone would leave every child `drag`.
		assert.deepEqual(result.inheritance.control, {
			body: "drag",
			paragraph: "drag",
			button: "drag",
		});
		assert.deepEqual(result.inheritance.armed, {
			body: "none",
			paragraph: "none",
			button: "none",
		});
	},
);

test("a strict CSP page is covered, with no violation", { skip }, () => {
	assert.deepEqual(result.cspViolations, { control: 0, armed: 0 });
	assert.equal(result.pages["/csp"].armed.dragArea, 0);
});

test(
	"the page cannot see the rule: no sheet, no node, one computed value",
	{ skip },
	() => {
		const [controlSheets, armedSheets] = result.invisible.styleSheets;
		assert.equal(armedSheets, controlSheets, "document.styleSheets");
		assert.deepEqual(result.invisible.adoptedStyleSheets, [0, 0]);
		const [controlNodes, armedNodes] = result.invisible.nodes;
		assert.equal(armedNodes, controlNodes, "no node was added");
		assert.equal(result.invisible.sameMarkup, true, "outerHTML is identical");
		assert.ok(
			result.invisible.computedProperties > 100,
			"the comparison covered the computed style, not a handful of names",
		);
		// The ONE thing an agent's `styles` read can tell: the property itself,
		// under the two names Chromium 156 enumerates it by.
		assert.deepEqual(result.invisible.differingProperties, [
			"app-region",
			"window-drag",
		]);
	},
);

test(
	"the rule follows the document through every kind of replacement",
	{ skip },
	() => {
		const nav = result.navigations;
		assert.equal(nav.loadUrl, 0, "a host navigation");
		assert.equal(nav.secondLoadUrl, 0, "the next host navigation");
		assert.equal(nav.historyBack, 0, "a history traversal");
		assert.equal(nav.historyBackUrl, "/fixed-drag");
		assert.equal(nav.pageNavigation, 0, "a navigation the page started");
		assert.equal(nav.pageNavigationUrl, "/body-drag");
		assert.equal(nav.reload, 0, "a reload");
		assert.equal(nav.sameDocument, 0, "a same-document navigation");
		assert.equal(nav.documentWrite, 0, "document.open() + write()");
		assert.equal(nav.documentWriteValue, "none");
		// Two inserts per committed document - its commit and its `dom-ready` -
		// and none for the same-document hop: the sheet dies with its document
		// (the measured reason for re-inserting), and a hop has no new document.
		assert.equal(nav.insertsForFiveDocuments, 10);
		assert.equal(nav.insertsAfterSameDocument, 10);
		assert.equal(nav.insertedShippedCss, true);
		for (const options of nav.insertOptions)
			assert.deepEqual(options, { cssOrigin: "user" });
	},
);

test("an injected press still reaches the page's button", { skip }, () => {
	// No regression in input delivery, before and after. This is NOT the OS
	// leg: `sendInputEvent` enters below the window's hit test.
	assert.deepEqual(result.input, { control: true, armed: true });
});

test(
	"a shadow tree styled before the sheet arrived is healed by the one re-style",
	{ skip },
	() => {
		const race = result.shadowRace;
		// THE GAP, pinned: with the sheet alone, late, the two shadow scopes keep
		// their stale `drag` and the document still holds a region. (If this
		// starts reading `none`, Blink re-matches shadow scopes on a user-sheet
		// insert and `PAGE_RESTYLE_SOURCE` has nothing left to do.)
		assert.deepEqual(race.afterSheetOnly, {
			early: "drag",
			inner: "drag",
			deep: "drag",
		});
		assert.ok(race.regionSheetOnly > 0, "the stale rects are a region");
		assert.equal(race.restyled, true);
		assert.deepEqual(race.afterRestyle, {
			early: "drag",
			inner: "none",
			deep: "none",
		});
		assert.equal(race.regionRestyled, 0);
		// What the page could have noticed, on a page with `transition: all` and
		// a document-wide MutationObserver: nothing. No transition event, no
		// mutation record, no adopted sheet left, and the carrier is not applied.
		assert.equal(race.seenAfter.events, race.seenBefore.events);
		assert.equal(race.seenAfter.records, race.seenBefore.records);
		assert.equal(race.seenAfter.adopted, 0);
		assert.equal(race.seenBefore.lineBreak, "auto");
		assert.equal(race.seenAfter.lineBreak, "auto");
		// THE SHIPPED PATH: whichever side of the race a load fell on, it ends
		// with no region.
		for (const [index, load] of race.loads.entries()) {
			assert.equal(load.inner, "none", `load ${index} (${load.early}): inner`);
			assert.equal(load.deep, "none", `load ${index} (${load.early}): deep`);
			assert.equal(load.dragArea, 0, `load ${index} (${load.early}): area`);
		}
	},
);

test(
	"child frames stay outside the rule, as they are outside Electron's read",
	{ skip },
	() => {
		// Electron 45.1 collects the main frame's regions only (electron#49256),
		// and `insertCSS` reaches the main frame only. The main frame of a page
		// whose IFRAME declares drag holds no region either way; the frame's own
		// value is untouched. If Electron starts reading child frames, the rule
		// needs a per-frame form - this row is where that shows up as a decision
		// rather than as a silent gap.
		assert.equal(result.frames.controlMain, 0);
		assert.equal(result.frames.armedMain, 0);
		assert.equal(result.frames.controlFrameBody, "drag");
		assert.equal(result.frames.armedFrameBody, "drag");
	},
);
