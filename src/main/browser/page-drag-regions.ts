/**
 * A TAB PAGE NEVER CONTRIBUTES A DRAG REGION TO THE APP'S WINDOW.
 *
 * THE REPORT (operator, desktop 0.67.0, macOS 27.2): in an agent-owned tab that
 * he had walked to himself, a physical click anywhere inside the page did
 * nothing, a physical double-click zoomed the window "as if I'd clicked the
 * titlebar", and the agent's own clicks on the same tab kept working.
 *
 * THE MECHANISM, read in Electron 45.1's source. The main window is
 * `titleBarStyle: "hidden"` (`titlebar-options.ts`), which Electron treats as
 * frameless, and in a frameless window:
 *
 *   - EVERY webContents has draggable-region reporting switched on, a third
 *     party's page included (`SetSupportsDraggableRegions(true)`,
 *     `electron_api_web_contents.cc:994`), and what the renderer reports is
 *     stored as that contents' region (`:2698-2720`);
 *   - every `WebContentsView` attached to the window is a region PROVIDER
 *     (`electron_api_web_contents_view.cc:145`);
 *   - a point is answered by the first provider that claims it, with no z-order
 *     and no occlusion test (`native_window.cc:775-779`), and the answer is
 *     `HTCAPTION` — title bar.
 *
 * So `-webkit-app-region: drag` (or `app-region: drag`, or Chromium 156's
 * `window-drag: move`) in a PAGE'S OWN stylesheet turns that part of our
 * window into title bar: macOS starts a (zero-distance) window drag on the
 * press and the page receives no mouse event, a double-click performs the
 * title-bar action, and CDP input — which never passes the window's hit test —
 * is untouched. All three symptoms, from one declaration this app never saw.
 * Pages written to run as an installed app or inside a native shell declare it
 * for their own header; nothing about that is hostile, and nothing in the host
 * neutralised it.
 *
 * THE RULE, AND WHY `initial` RATHER THAN `no-drag`. Measured in the pinned
 * Electron (`scripts/browser-page-drag-regions-electron.test.mjs` re-measures
 * it on every run):
 *
 *   - the property INHERITS, so one `drag` on `body` makes every box in the
 *     page a drag rect, and the reset has to reach every element rather than
 *     the root;
 *   - `initial !important` from the USER origin computes to `none` on every
 *     element — over an author `!important`, over an inline `!important`, on
 *     `::before`/`::after` boxes and inside shadow trees. `none` means the
 *     element reports nothing at all: the document has no region to send;
 *   - `no-drag` (and the keyword `none`, which this Blink maps to it) would win
 *     the same cascade, but it makes every box in every page REPORT a rect on
 *     each layout that moves one — a per-layout walk and IPC on pages that
 *     never asked for a region, to subtract from a region that is empty.
 *
 * The user origin is what makes it unconditional: user `!important` outranks
 * every author declaration by the cascade's own order, so no specificity or
 * source-order race with the page exists.
 *
 * WHAT THE PAGE AND THE AGENT SEE: one computed value. A user-origin sheet is
 * not in `document.styleSheets` or `adoptedStyleSheets`, adds no node, is not
 * subject to the page's CSP (it is not page content), and changes `app-region`
 * itself (with its alias `window-drag`), which now reads `none`. The presence
 * overlay is not involved: it never sets the property, and the re-style below
 * puts `adoptedStyleSheets` back exactly as it found it.
 *
 * PER DOCUMENT, BECAUSE THE SHEET DIES WITH THE DOCUMENT (measured: the rule
 * was gone after the next `loadURL`). It is re-inserted on `did-navigate`, the
 * main frame's cross-document commit; a same-document navigation keeps the
 * document and the sheet with it. NOT before the first navigation: a fresh
 * WebContents has no renderer to answer (the same fact `CdpPool.attach` is
 * built around), and its empty document has no author CSS. Popups are denied
 * and re-opened as ordinary navigations, so no author document reaches a tab
 * view without a commit.
 *
 * MAIN FRAME ONLY, which is all Electron reads: child frames' regions are not
 * collected in 45.1 ("works for main frames, but does not work for child
 * frames", `electron_api_web_contents.cc:992`, electron#49256). If that issue
 * is ever fixed this needs a per-frame form, and the Electron scenario's
 * subframe row is where it would show.
 *
 * THE SHEET LANDS ONE IPC AFTER THE COMMIT, AND BLINK DOES NOT FULLY CATCH UP
 * ON ITS OWN - so the insert is followed by one re-style. Measured, and the
 * reason the second half of this module exists: an element INSIDE A SHADOW TREE
 * that was styled before the sheet arrived keeps its stale `drag` afterwards
 * (light-DOM elements are re-matched; shadow scopes are not), and on a fixture
 * that styles its shadow tree from an inline script the race was lost on about
 * half the loads. Web-component pages are exactly the ones that declare a
 * region in a shadow tree. What re-matches those elements is an inherited
 * property CHANGING on their ancestors, which is what `PAGE_RESTYLE_SOURCE`
 * does for the length of one synchronous task (see it for why that property
 * and that shape, and what was measured and rejected).
 *
 * WHAT IS LEFT OF THE WINDOW: between the commit and the two messages landing,
 * a page that lays out a drag rect in its first frame holds it for that long.
 * A person cannot aim a click into it, and it closes on its own.
 *
 * NO KEY IS KEPT AND NOTHING IS REMOVED. One small sheet per document needs no
 * tidying, and Electron could not tidy it anyway: `removeInsertedCSS` removes
 * author-origin sheets only (measured - a user-origin key survived it).
 */

/**
 * All three spellings, though any one of them resets the others: Chromium 156
 * has `window-drag: move` beside `app-region: drag` and the prefixed form, and
 * the three share one cascade slot (measured - `app-region: initial !important`
 * alone turned an author `window-drag: move !important` into `none`). They are
 * all named so the rule does not depend on that aliasing staying as it is. The
 * pseudo-elements are the ones that make boxes of their own.
 */
export const PAGE_DRAG_REGION_RESET_CSS =
	"*, *::before, *::after, *::marker, *::backdrop " +
	"{ -webkit-app-region: initial !important; app-region: initial !important; " +
	"window-drag: initial !important; }";

/**
 * ONE RE-STYLE, SO THE RULE ALSO REACHES WHAT WAS STYLED BEFORE IT ARRIVED.
 *
 * Runs in the host's isolated world, in ONE synchronous task: adopt a sheet
 * that changes an inherited property on every element, read one computed value
 * (which makes Blink re-style the document, shadow trees included, with the
 * user sheet now in the cascade), and take the sheet out again. No frame and no
 * page script can run in between, so:
 *
 *   - layout never runs with the changed value - no shift, nothing painted;
 *   - nothing is written to the DOM - a MutationObserver records nothing;
 *   - nothing is left applied - `adoptedStyleSheets` is what it was.
 *
 * WHY `line-break`. The carrier has to be inherited (it must reach a shadow
 * tree through its host), must make Blink re-match rules rather than copy the
 * value down (measured: `color` and a custom property propagate WITHOUT
 * re-matching and heal nothing), and must not be animatable - `orphans` healed
 * nothing here either, because a page with `transition: all` turns the change
 * into a transition and 12 transition events reached the page. `line-break` is
 * a keyword property (no transition without the page opting in to discrete
 * ones), only means anything during layout, and is one almost no stylesheet
 * sets. It is declared on `*`, not on the root, so a page that sets it on
 * `body` does not stop the change from reaching the hosts below.
 *
 * `[...sheets]` because `adoptedStyleSheets` is a LIVE array: holding the
 * object itself and assigning it back restored a list that still contained the
 * sheet (measured, the first version of this).
 *
 * WHAT IT DOES NOT HEAL: a host whose own `line-break` the page pins with an
 * `!important` of higher specificity, or a shadow tree that sets `line-break`
 * on its own root element. Neither has been seen; both would need the page to
 * also declare a drag region inside that tree and to win the race.
 */
export const PAGE_RESTYLE_SOURCE = `(() => {
	const root = document.documentElement;
	if (!root) return false;
	const sheets = [...document.adoptedStyleSheets];
	const nudge = new CSSStyleSheet();
	nudge.replaceSync("* { line-break: anywhere !important; }");
	document.adoptedStyleSheets = [...sheets, nudge];
	try {
		void getComputedStyle(root).lineBreak;
	} finally {
		document.adoptedStyleSheets = sheets;
	}
	return true;
})()`;

/** The slice of Electron's `WebContents` this needs, so a test can hand it a
 * recording fake rather than boot a browser. */
export interface PageDragRegionTarget {
	insertCSS(
		css: string,
		options?: { cssOrigin?: "user" | "author" },
	): Promise<string>;
	executeJavaScriptInIsolatedWorld(
		worldId: number,
		scripts: Array<{ code: string }>,
	): Promise<unknown>;
	on(event: "did-navigate", listener: () => void): unknown;
	isDestroyed(): boolean;
}

/**
 * Arm one tab view: from here on, every document its main frame commits gets
 * the reset, then the one re-style. Called once, where the view is built, so no
 * tab view exists without it.
 *
 * @param isolatedWorldId the world the host's own page reads run in
 *   (`actions/page.ts`); the re-style leaves nothing behind in it.
 */
export function keepPageOutOfWindowDragRegions(
	contents: PageDragRegionTarget,
	isolatedWorldId: number,
): void {
	contents.on("did-navigate", () => {
		if (contents.isDestroyed()) return;
		contents
			.insertCSS(PAGE_DRAG_REGION_RESET_CSS, { cssOrigin: "user" })
			// Only once the sheet is in: a re-style before it would re-match
			// against a cascade that does not have the rule yet.
			.then(() =>
				contents.isDestroyed()
					? undefined
					: contents.executeJavaScriptInIsolatedWorld(isolatedWorldId, [
							{ code: PAGE_RESTYLE_SOURCE },
						]),
			)
			.catch(() => {
				// The document was replaced or the view destroyed before either
				// landed. The next commit does both again, and a destroyed view
				// has no region to report.
			});
	});
}
