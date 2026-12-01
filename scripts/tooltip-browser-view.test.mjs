import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * S5: TOOLTIPS NEVER PAUSE THE BROWSER VIEW — the kind table, not a measurement.
 *
 * THE CHANGE THIS FILE PINS. Until S5 the shared `Tooltip` registered with the
 * browser-view policy for every tooltip that reached the native view: hovering a
 * sidebar row with the Browser route open hid the page, and once hidden the
 * tooltip was readable over a blank surface. Both halves were wrong. The ruling
 * is that a tooltip, hover card or toast NEVER pauses, by kind; placement is the
 * channel (the conversation flyout opens below its row, the panel rail drops its
 * tooltip), and `data-suppressed-by` can never name a tooltip.
 *
 * WHY THE ASSERTIONS ARE MOSTLY PURE. The policy's decision for a kind is a
 * value, not a measurement: what a menu does depends on its painted rect, and
 * that half belongs to the native probe (`browser-chrome-s4b-probe`'s S5 rows).
 * What is decidable here — and what a regression would silently break — is the
 * TABLE, the registry's refusal of a never-kind, the release path, and the call
 * sites' placement.
 */

const bundle = await build({
	stdin: {
		contents: [
			'export { OVERLAY_KIND_CLASS, overlayClassOfId, isPausingOverlayId, suppressBrowserView, suppressedOverlayIds, browserViewSuppressed } from "./src/renderer/src/shared/browser-view-policy";',
			// The real class merger, so the hint's width test below asserts what the
			// panel ends up wearing rather than what the call site typed.
			'export { cn } from "./src/renderer/src/shared/lib/utils";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const policy = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const read = (path) => readFileSync(path, "utf8");

test("the kind table is exhaustive and only four names never pause", () => {
	const never = Object.entries(policy.OVERLAY_KIND_CLASS)
		.filter(([, klass]) => klass === "never")
		.map(([kind]) => kind)
		.sort();
	assert.deepEqual(never, [
		"address-suggestions-native",
		"hover-card",
		"toast",
		"tooltip",
	]);
	// Every other entry has a class the registry knows how to treat.
	for (const [kind, klass] of Object.entries(policy.OVERLAY_KIND_CLASS)) {
		assert.ok(
			["pause-modal", "pause-measured", "own-state", "never"].includes(klass),
			`${kind}: ${klass}`,
		);
	}
});

test("a tooltip, hover card or toast id is not a pausing id", () => {
	for (const kind of ["tooltip", "hover-card", "toast"]) {
		assert.equal(policy.overlayClassOfId(`${kind}:x:y`), "never");
		assert.equal(policy.isPausingOverlayId(`${kind}:x:y`), false);
	}
	// The native suggestion child is above a LIVE page and is not a DOM overlay.
	assert.equal(
		policy.isPausingOverlayId("address-suggestions-native:x"),
		false,
	);
	// Unknown prefixes are refused too: a hand-written id cannot bypass the table.
	assert.equal(policy.isPausingOverlayId("something-else:x"), false);
});

test("registering a never-kind is a no-op; nothing names a tooltip", () => {
	const before = policy.suppressedOverlayIds();
	// In this node bundle `import.meta.env` is absent, so the dev throw is not the
	// path under test; the production no-op is, and either way the id must not
	// reach the snapshot.
	policy.suppressBrowserView("tooltip:x:1")();
	assert.deepEqual(policy.suppressedOverlayIds(), before);
	assert.equal(policy.browserViewSuppressed(), false);
});

test("a dialog registers while open and releases on close", () => {
	assert.equal(policy.browserViewSuppressed(), false);
	const release = policy.suppressBrowserView("dialog:test:dialog");
	assert.equal(policy.browserViewSuppressed(), true);
	assert.deepEqual(policy.suppressedOverlayIds(), ["dialog:test:dialog"]);
	release();
	assert.equal(policy.browserViewSuppressed(), false);
	// The sweep the paused state relies on: every live id names a pausing kind.
	for (const id of [
		"menu:test",
		"sheet:test",
		"browser-state:start-page:test",
	]) {
		const off = policy.suppressBrowserView(id);
		for (const live of policy.suppressedOverlayIds())
			assert.equal(policy.isPausingOverlayId(live), true, live);
		off();
	}
	assert.deepEqual(policy.suppressedOverlayIds(), []);
});

test("the shared Tooltip no longer imports or registers with the policy", () => {
	const tooltip = read("src/renderer/src/shared/components/ui/tooltip.tsx");
	assert.doesNotMatch(tooltip, /browser-view-policy/);
	assert.doesNotMatch(tooltip, /overlayName/);
	assert.doesNotMatch(tooltip, /useSuppressBrowserView/);
});

test("the sidebar conversation flyout opens below its row, inside the sidebar", () => {
	const sidebar = read(
		"src/renderer/src/features/chat/components/chat-sidebar.tsx",
	);
	const block = sidebar.slice(
		sidebar.indexOf("const withFlyout"),
		sidebar.indexOf("const withFlyout") + 3000,
	);
	assert.match(block, /side="bottom"/);
	assert.match(block, /align="start"/);
	assert.doesNotMatch(block, /^\s*side="right"$/m);
	assert.doesNotMatch(block, /overlayName=/);
	assert.match(block, /w-\(--radix-tooltip-trigger-width\)/);
});

test("the panel rail's tooltip is conditional on a mounted browser view", () => {
	const rail = read(
		"src/renderer/src/shared/components/navigation/panel-rail-item.tsx",
	);
	// A tooltip may not pause, so with a view under the pane the label is clipped;
	// the wrapper mounts it only when no surface is mounted, and `aria-label`
	// carries the name then. On every other route the tooltip is unchanged. The
	// side is direction-aware: in RTL the rail stands at the window's left, so the
	// label has to open toward the pane on its right.
	assert.match(
		rail,
		/<BrowserSafeTooltip\s+content=\{label\}\s+side=\{direction === "rtl" \? "right" : "left"\}/,
	);
	assert.doesNotMatch(rail, /useSuppressBrowserView/);
	assert.match(rail, /aria-label=\{ariaLabel \?\? label\}/);
	// The wrapper itself is the one place the presence decision lives, and it
	// must not import the pause path beyond the read-only presence hook.
	const wrapper = read(
		"src/renderer/src/shared/components/ui/browser-safe-tooltip.tsx",
	);
	assert.match(wrapper, /useBrowserViewPresent/);
	assert.doesNotMatch(wrapper, /suppressBrowserView/);
});

test("the collapsed sidebar and profile tooltips are restored conditionally", () => {
	for (const path of [
		"src/renderer/src/shared/components/navigation/sidebar-navigation.tsx",
		"src/renderer/src/shared/components/navigation/user-profile-sidebar.tsx",
	]) {
		const source = read(path);
		assert.match(source, /<BrowserSafeTooltip\s+content=/);
	}
});

test("BrowserSafeTooltip keeps ONE tree and uses the Tooltip's suppressed prop (U8)", () => {
	const wrapper = read(
		"src/renderer/src/shared/components/ui/browser-safe-tooltip.tsx",
	);
	assert.match(
		wrapper,
		/suppressed=\{viewPresent \|\| Boolean\(props\.suppressed\)\}/,
	);
	/* Discard follows the view, OR the caller's own opt-in (Team Bridge's Back,
	   #1668 agent review round 1 m2): the wrapper must not override it. */
	assert.match(
		wrapper,
		/discardWhileSuppressed=\{\s*viewPresent \|\| Boolean\(props\.discardWhileSuppressed\)\s*\}/,
	);
	assert.doesNotMatch(
		wrapper,
		/<\/>/,
		"a bare-children branch replaces the trigger and drops focus",
	);
});

test("the presence control's hint opens above the address row, never over the page", () => {
	// Design review round 1, D2: the native view starts directly under the
	// address row, stays visible while a tooltip is open and paints above the
	// DOM, so `side="bottom"` put 94% of the hint (248x58 of 256x60 px) under
	// the page. It is the only text that says what Take over does.
	const control = read(
		"src/renderer/src/features/browser/components/browser-presence-control.tsx",
	);
	const tooltips = control.match(/<Tooltip\b[^>]*>/g) ?? [];
	assert.equal(tooltips.length, 1, "one tooltip in the control");
	assert.match(tooltips[0], /\bside="top"/);
	assert.match(tooltips[0], /\balign="end"/);
	assert.doesNotMatch(control, /side="(bottom|left|right)"/);
	assert.doesNotMatch(control, /useSuppressBrowserView|overlayName=/);
});

test("the presence control's hint is wide enough to stay above the row in every locale", () => {
	// Design review round 2, D2. `side="top"` is a preference, not a guarantee:
	// the shared tooltip's collision handling flips a panel that does not fit.
	// Measured in the real app: 75.2 px above the address row; the panel is
	// 17.4 px per line + 8 px padding, so 3 lines = 60.2 px fit and 4 lines =
	// 77.6 px do not (2.4 px over). At the shared 256 px cap the Take over hint
	// was 4 lines in es, fr and vi and 6 in ru (112.4 px), so those four locales
	// got it below the row, 97.4% under the page (ru 98.2%).
	//
	// THE INVARIANT IS HEIGHT. Width is only the lever: measured per locale on
	// a clone of the live panel, ru is 3 lines from a 416 px cap (es and vi from
	// 288, fr from 320), and every cap from 416 to 560 px keeps all eight
	// locales at 60.2 px or less. This file cannot lay text out, so it pins the
	// three things that measurement rests on: the cap the panel really wears,
	// the measured window, and the strings that were measured.
	const control = read(
		"src/renderer/src/features/browser/components/browser-presence-control.tsx",
	);
	const [tooltip] = control.match(/<Tooltip\b[^>]*>/g) ?? [];
	const className = tooltip?.match(/\bclassName="([^"]+)"/)?.[1];
	assert.ok(className, "the hint's Tooltip carries its own width cap");

	// 1. The cap reaches the panel. `Tooltip` forwards `className` to the
	// content element, which is the one that owns `max-w-64`; the override only
	// works because the merger drops the shared cap rather than keeping both.
	const shared = read("src/renderer/src/shared/components/ui/tooltip.tsx");
	const base = shared.match(/"([^"]*\bmax-w-64\b[^"]*)"/)?.[1];
	assert.ok(base, "the shared panel is still capped by max-w-64 (256 px)");
	const merged = policy.cn(base, className).split(/\s+/);
	assert.ok(merged.includes(className), "the wider cap survives the merge");
	assert.ok(!merged.includes("max-w-64"), "the 256 px cap is dropped");

	// 2. The cap is inside the measured window. 16 px per rem is the app's root
	// size (it is what makes `max-w-64` the 256 px the review measured).
	const rem = className.match(
		/^max-w-\[min\((\d+(?:\.\d+)?)rem,calc\(100vw-1rem\)\)\]$/,
	)?.[1];
	assert.ok(rem, `unexpected cap shape: ${className}`);
	const capPx = Number(rem) * 16;
	assert.ok(
		capPx >= 416 && capPx <= 560,
		`a ${capPx} px cap is outside 416-560 px, the range measured to keep every locale at 3 lines`,
	);

	// 3. The strings are the ones measured. A code-point count is NOT a width
	// (a CJK glyph is about twice a Latin one), so this proves nothing about
	// fit; it is a tripwire that says "re-measure against 75.2 px" when a hint
	// grows past the longest string the measurement covered. ru was that string
	// (174 code points; vi, the other locale measured at all five row widths,
	// is 131) and the binding one: the last to reach 3 lines. A shorter hint
	// passes; only growth past what was measured asks for a new measurement.
	const hint = (locale) =>
		JSON.parse(read(`src/i18n/catalogues/${locale}/ui.browser.presence.json`))[
			"ui.browser.presence.bar.take_over_hint"
		];
	const MEASURED_LONGEST = 174; // ru, in code points, at the round-2 head
	for (const locale of ["en", "es", "fr", "hi", "ru", "ur", "vi", "zh-CN"]) {
		const length = [...hint(locale)].length;
		assert.ok(
			length <= MEASURED_LONGEST,
			`${locale}: the Take over hint is ${length} code points, longer than the ${MEASURED_LONGEST} that were measured to fit in 3 lines; re-measure its height against the 75.2 px above the row`,
		);
	}
});

test("the surface still publishes why the page is hidden", () => {
	const surface = read(
		"src/renderer/src/features/browser/components/browser-surface.tsx",
	);
	assert.match(surface, /data-suppressed-by=\{suppressedBy\}/);
});
