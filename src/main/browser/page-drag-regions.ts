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
 * AND THE REGION OUTLIVES THE DOCUMENT THAT DECLARED IT (review round 1, and
 * the state that fits the report best). Electron never clears a webContents'
 * stored region: `DraggableRegionsChanged` is its only writer
 * (`electron_api_web_contents.cc:2720`) and nothing resets it on navigation.
 * Blink, for its part, reports only from a document that has computed a
 * drag/no-drag style (`LocalFrameView::UpdateDocumentDraggableRegions` returns
 * early on `!HasDraggableRegions()`, `local_frame_view.cc:1984-1988`) - a
 * document with none sends nothing, not even an empty list. So the region a tab
 * holds is the LAST one any document in it reported, for the life of the tab:
 * one page with a large drag rect, at any point, and every page shown in that
 * tab afterwards is title bar while computing `none` everywhere. Measured in
 * Electron 45.1 from Electron's own region log: `/drag` stores one 800x600
 * rect; `/plain` and `/plain2` after it produce no update at all.
 *
 * THE RULE THEREFORE HAS TWO HALVES, AND EACH FAILS ALONE (the variants row of
 * `scripts/browser-page-drag-regions-electron.test.mjs` re-measures all three
 * against Electron's stored region on every run):
 *
 *   - `*` gets `initial !important`, so NOTHING THE PAGE DECLARES CLAIMS. The
 *     property inherits (one `drag` on `body` makes every box a drag rect), so
 *     the reset has to reach every element; from the user origin it computes
 *     to `none` over an author `!important`, an inline `!important`, on
 *     `::before`/`::after` boxes and inside shadow trees. Alone, it prevents a
 *     region and never clears one: a document that computes `none` everywhere
 *     does not report, and the tab keeps what it held.
 *   - `:root` gets `no-drag !important`, so EVERY DOCUMENT REPORTS, and what it
 *     reports is one subtracting rect - which Electron folds to an empty
 *     region, overwriting whatever the tab held. `:root` outranks `*` at the
 *     same origin and importance, and every other element is named by `*`
 *     itself, so the root's value is not inherited by anything. Alone, it
 *     clears a stale region and prevents nothing: an author `drag` on `body`
 *     beats an inherited value.
 *
 * `no-drag` on EVERY element would do both jobs with one selector, and is not
 * used because every box in every page would then report a rect on each layout
 * that moves one. With the two rules a document reports exactly one rect (its
 * root box), re-sent when that box changes size.
 *
 * WHAT THE CLEARING HALF DEPENDS ON: the root element having a visible box.
 * Blink skips an element that is not `visibility: visible` or has no box
 * (`LayoutObject::AddDraggableRegions`), so a document whose root is
 * `display: none` or `visibility: hidden` does not report until it stops being
 * so. A zero-height root still reports (measured: `/fixed-drag`, whose content
 * is all out of flow). Forcing the root visible would change what pages draw,
 * and is not done.
 *
 * NO MAIN-PROCESS RESET EXISTS. The stored region has no JS accessor, and the
 * only switch near it (`WebContents::SetDisableDraggableRegions`) is a
 * process-wide static that would also disable the shell's own title bar. Making
 * the document report is the mechanism Electron leaves.
 *
 * The user origin is what makes both halves unconditional: user `!important`
 * outranks every author declaration by the cascade's own order, so no
 * specificity or source-order race with the page exists.
 *
 * WHAT THE PAGE AND THE AGENT SEE: one computed property. A user-origin sheet
 * is not in `document.styleSheets` or `adoptedStyleSheets`, adds no node, is
 * not subject to the page's CSP (it is not page content), and changes
 * `app-region` itself (with its alias `window-drag`): `no-drag` on the root
 * element, `none` on everything else. The presence overlay is not involved: it
 * never sets the property, and the re-style below puts `adoptedStyleSheets`
 * back exactly as it found it.
 *
 * PER DOCUMENT, BECAUSE THE SHEET DIES WITH THE DOCUMENT (measured: the rule
 * was gone after the next `loadURL`). It is inserted on `did-navigate`, the
 * main frame's cross-document commit, AND on `dom-ready`: a `javascript:` URL
 * that returns markup replaces the Document with no commit at all (measured in
 * the built app, review round 1 - only `dom-ready` and the load events fire).
 * Two inserts into one document are the same rule twice; nothing is tracked to
 * avoid the second, because the only thing that identifies a Document from here
 * is the sheet itself. A same-document navigation keeps the document and the
 * sheet with it. A view that ALREADY shows a document when it is armed is
 * treated at once; a fresh WebContents has no renderer to answer (the same
 * fact `CdpPool.attach` is built around) and is left until its first commit.
 *
 * POPUP WINDOWS ARE NOT ARMED, AND DO NOT NEED TO BE. `window.open` from a tab
 * produces a hidden popup `BrowserWindow` of its own (measured in the built
 * app: unarmed, its body computing `drag`). That window is `frame: true`, and
 * Electron drops every region reported to a framed owner
 * (`electron_api_web_contents.cc:2709`), so it has no title-bar hit test for a
 * page to claim. A link that opens a new TAB goes through `buildView` and is
 * armed like any other.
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
 * WHAT IS LEFT OF THE WINDOW: between the commit and the messages landing, a
 * page that lays out a drag rect in its first frame holds it for that long. It
 * closes on its own WHETHER OR NOT THAT DOCUMENT SURVIVES: if it stays, the
 * sheet lands in it; if it is replaced first (an interstitial that redirects),
 * the next document's own report overwrites what it left behind.
 *
 * NO KEY IS KEPT AND NOTHING IS REMOVED. One small sheet per document needs no
 * tidying, and Electron could not tidy it anyway: `removeInsertedCSS` removes
 * author-origin sheets only (measured - a user-origin key survived it).
 */

/**
 * All three spellings, though any one of them sets the others: Chromium 156
 * has `window-drag: move` beside `app-region: drag` and the prefixed form, and
 * the three share one cascade slot (measured - `app-region: initial !important`
 * alone turned an author `window-drag: move !important` into `none`, and
 * `window-drag: none` reads back as `app-region: no-drag`). They are all named
 * so the rule does not depend on that aliasing staying as it is. The
 * pseudo-elements are the ones that make boxes of their own.
 */
export const PAGE_DRAG_REGION_RESET_CSS =
	"*, *::before, *::after, *::marker, *::backdrop " +
	"{ -webkit-app-region: initial !important; app-region: initial !important; " +
	"window-drag: initial !important; } " +
	":root { -webkit-app-region: no-drag !important; " +
	"app-region: no-drag !important; window-drag: none !important; }";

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
	on(event: "did-navigate" | "dom-ready", listener: () => void): unknown;
	isDestroyed(): boolean;
	/** Empty until the first navigation: a WebContents with no document. */
	getURL(): string;
}

/**
 * Arm one tab view: from here on, every document its main frame shows gets the
 * rule, then the one re-style - so it claims nothing and its report empties
 * whatever region the tab held. Called once, where the view is built, so no tab
 * view exists without it.
 *
 * @param isolatedWorldId the world the host's own page reads run in
 *   (`actions/page.ts`); the re-style leaves nothing behind in it.
 */
export function keepPageOutOfWindowDragRegions(
	contents: PageDragRegionTarget,
	isolatedWorldId: number,
): void {
	const apply = () => {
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
				// The document was replaced, the renderer is gone or the view was
				// destroyed before either landed. The next document does both
				// again, and a destroyed view has no region to report.
			});
	};
	// The commit, for every ordinary navigation: the earliest point the new
	// document can take a sheet.
	contents.on("did-navigate", apply);
	// And the parsed document, for the one that arrives with no commit (a
	// `javascript:` URL returning markup). After a commit this repeats the
	// same rule in the same document, which changes nothing.
	contents.on("dom-ready", apply);
	// A view armed with a document already in it (never `buildView`'s case, a
	// fresh view has none): that document is the one a person is looking at,
	// and the tab may already hold a region from it or from one before it.
	if (contents.getURL() !== "") apply();
}
