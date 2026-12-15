import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const ROOT = process.cwd();
const require = createRequire(import.meta.url);
const CSS = readFileSync(
	join(ROOT, "src/renderer/src/styles/index.css"),
	"utf8",
);
const TAG_HEADER_SOURCE = readFileSync(
	join(ROOT, "src/renderer/src/features/chat/components/chat-tag-header.tsx"),
	"utf8",
);

const bundled = await build({
	stdin: {
		contents:
			'export { SidebarSectionHeading } from "./src/renderer/src/features/chat/components/sidebar-section-heading";' +
			' export { NeedsYouJumpPill, isNeedsYouAboveFold } from "./src/renderer/src/features/chat/components/needs-you-jump-pill";' +
			' export { renderToStaticMarkup } from "react-dom/server";' +
			' export { createElement } from "react";',
		resolveDir: ROOT,
	},
	bundle: true,
	platform: "node",
	format: "cjs",
	write: false,
	jsx: "automatic",
	tsconfig: "tsconfig.app.json",
});

const mod = { exports: {} };
new Function("module", "exports", "require", bundled.outputFiles[0].text)(
	mod,
	mod.exports,
	require,
);
const {
	SidebarSectionHeading,
	NeedsYouJumpPill,
	isNeedsYouAboveFold,
	renderToStaticMarkup,
	createElement,
} = mod.exports;

const STICKY_HEADING_ATTR_RE = /data-sidebar-sticky-heading=""/;
const STICKY_BACKDROP_ATTR_RE =
	/<span aria-hidden="true" data-sidebar-sticky-backdrop="" class="pointer-events-none absolute inset-0 -z-10 rounded-sm"><\/span>/;
const STICKY_CLASSES_RE =
	/\bsticky\b[^"]*\btop-0\b[^"]*\bz-20\b[^"]*-mx-1\b[^"]*\bpx-3\b[^"]*\bisolate\b/;
const NO_W_FULL_ON_HEADING_RE =
	/data-sidebar-section-heading=""[^>]*\bw-full\b/;
const HAS_ACTION_ATTR_RE = /data-sidebar-heading-has-action=""/;
const CONTAINER_CHATHEADING_RE = /@container\/chatheading/;
const INSET_FOCUS_RING_RE = /focus-visible:-outline-offset-2!/;
const FLOATING_ATTR_RE = /data-lo-floating=""/;
const JUMP_ATTR_RE = /data-sidebar-needs-you-jump=""/;
const JUMP_CLASS_RE = /\blo-needs-you-jump\b/;
const SHADOW_OVERLAY_RE = /\bshadow-overlay\b/;
const ARROW_UP_RE = /lucide-arrow-up/;
const ARROW_FORCED_COLORS_RE = /forced-colors:text-\[CanvasText\]/;
const BORDER_CLASS_RE = /\bborder(?:-[a-z0-9-]+)?\b/;
const PILL_TRANSITION_OVERRIDE_RE =
	/\b(?:transition-colors|duration-fast|ease-out-quart)\b/;
const STICKY_EDGE_CUE_MASK_RE =
	/\[data-lo-sidebar-edge-cues="sticky"\]\s*\{[\s\S]*?mask-image:\s*linear-gradient\([\s\S]*?black 0,[\s\S]*?--lo-sidebar-bottom-fade[\s\S]*?scroll-padding-top:\s*calc\(var\(--lo-sidebar-sticky-h,\s*24px\)\s*\+\s*4px\)/;
const LEGACY_SCROLLER_SKIRT_RE =
	/\[data-lo-sidebar-edge-cues="sticky"\]::before/;
const HEADING_DISSOLVE_SKIRT_RE =
	/\[data-sidebar-sticky-heading\]\s*>\s*\[data-sidebar-sticky-backdrop\]::after\s*\{[\s\S]*?top:\s*100%;[\s\S]*?inset-inline:\s*0;[\s\S]*?height:\s*16px;[\s\S]*?pointer-events:\s*none;[\s\S]*?opacity:\s*0;[\s\S]*?background:\s*linear-gradient\(to bottom,\s*var\(--color-surface\),\s*transparent\);[\s\S]*?transition:\s*opacity 120ms ease;/;
const HEADING_DISSOLVE_REDUCED_MOTION_RE =
	/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\[data-sidebar-sticky-heading\]\s*>\s*\[data-sidebar-sticky-backdrop\]::after\s*\{\s*transition:\s*none;\s*\}\s*\}/;
const GLASS_SCROLLER_MASK_CLEARED_RE =
	/html\[data-glass~="sidebar"\]\s+\[data-lo-sidebar-edge-cues="sticky"\]\s*\{\s*mask-image:\s*none;\s*\}/;
const GLASS_SKIRT_HIDDEN_RE =
	/html\[data-glass~="sidebar"\]\s+\[data-sidebar-sticky-heading\]\s*>\s*\[data-sidebar-sticky-backdrop\]::after\s*\{\s*display:\s*none;\s*\}/;
const STUCK_QUERY_RE =
	/@container scroll-state\(stuck: top\)\s*\{\s*\[data-sidebar-sticky-heading\]\s*>\s*\[data-sidebar-sticky-backdrop\]::after\s*\{\s*opacity:\s*1;\s*\}[\s\S]*?html\[data-glass~="sidebar"\][\s\S]*?\[data-sidebar-sticky-backdrop\]\s*\{[\s\S]*?--lo-glass-a-band-floor[\s\S]*?backdrop-filter:\s*blur\(12px\);/;
const JUMP_CSS_RE =
	/\.lo-needs-you-jump\s*\{[\s\S]*?--lo-accent\)\s*12%[\s\S]*?--tw-inset-shadow:\s*inset 0 0 0 1px[\s\S]*?@starting-style/;
const JUMP_REDUCED_MOTION_RE =
	/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.lo-needs-you-jump\s*\{/;
const JUMP_GLASS_RE =
	/html\[data-glass~="sidebar"\]\s+\.lo-needs-you-jump\s*\{[\s\S]*?max\(\s*var\(--lo-glass-a-overlay,\s*1\),\s*var\(--lo-glass-a-elevated,\s*1\),\s*var\(--lo-glass-a-band-floor,\s*1\)\s*\)[\s\S]*?backdrop-filter:\s*blur\(12px\);/;
const JUMP_FORCED_COLORS_RE =
	/@media \(forced-colors: active\)\s*\{\s*\.lo-needs-you-jump\s*\{\s*background-color:\s*Canvas;\s*color:\s*CanvasText;\s*--tw-inset-shadow:\s*0 0 #0000;\s*\}\s*\}/;
const TAG_HEADER_STICKY_GATE_RE =
	/const sticky = Boolean\(headingId\) && !unused;[\s\S]*?sticky \? \{ "data-sidebar-sticky-heading": "" \} : \{\}[\s\S]*?sticky && "sticky top-0 z-20 -mx-1 px-1 isolate"[\s\S]*?data-sidebar-sticky-backdrop=""/;

test("SidebarSectionHeading renders sticky by default with gutter bleed, backdrop, and action container support", () => {
	const plain = renderToStaticMarkup(
		createElement(SidebarSectionHeading, { label: "Needs you" }),
	);
	assert.match(plain, STICKY_HEADING_ATTR_RE);
	assert.match(plain, STICKY_CLASSES_RE);
	assert.match(plain, STICKY_BACKDROP_ATTR_RE);
	assert.doesNotMatch(plain, NO_W_FULL_ON_HEADING_RE);
	assert.doesNotMatch(plain, HAS_ACTION_ATTR_RE);

	const withAction = renderToStaticMarkup(
		createElement(SidebarSectionHeading, {
			label: "Unread",
			action: createElement("button", { type: "button" }, "Mark all 1 read"),
		}),
	);
	assert.match(withAction, STICKY_HEADING_ATTR_RE);
	assert.match(withAction, HAS_ACTION_ATTR_RE);
	assert.match(withAction, CONTAINER_CHATHEADING_RE);

	const withDisclosure = renderToStaticMarkup(
		createElement(SidebarSectionHeading, {
			label: "Temporary · 1",
			disclosure: {
				key: "temporary",
				open: true,
				toggle: () => {},
				glyph: null,
			},
		}),
	);
	assert.match(withDisclosure, STICKY_HEADING_ATTR_RE);
	assert.match(withDisclosure, INSET_FOCUS_RING_RE);

	const nonSticky = renderToStaticMarkup(
		createElement(SidebarSectionHeading, { label: "Plain", sticky: false }),
	);
	assert.doesNotMatch(nonSticky, STICKY_HEADING_ATTR_RE);
	assert.doesNotMatch(nonSticky, STICKY_BACKDROP_ATTR_RE);
	assert.doesNotMatch(nonSticky, STICKY_CLASSES_RE);
});

test("ChatTagHeader gates stickiness strictly on top-level tag groups (not nested sub-headers or unused tags)", () => {
	assert.match(TAG_HEADER_SOURCE, TAG_HEADER_STICKY_GATE_RE);
});

test("index.css harmonizes sticky sidebar headers with scroll fades, Window Glass, and the Needs you jump pill", () => {
	assert.match(CSS, STICKY_EDGE_CUE_MASK_RE);
	assert.doesNotMatch(CSS, LEGACY_SCROLLER_SKIRT_RE);
	assert.match(CSS, HEADING_DISSOLVE_SKIRT_RE);
	assert.match(CSS, HEADING_DISSOLVE_REDUCED_MOTION_RE);
	assert.match(CSS, GLASS_SCROLLER_MASK_CLEARED_RE);
	assert.match(CSS, GLASS_SKIRT_HIDDEN_RE);
	assert.match(CSS, STUCK_QUERY_RE);
	assert.match(CSS, JUMP_CSS_RE);
	assert.match(CSS, JUMP_REDUCED_MOTION_RE);
	assert.match(CSS, JUMP_GLASS_RE);
	assert.match(CSS, JUMP_FORCED_COLORS_RE);
});

test("isNeedsYouAboveFold handles all fold and visibility boundaries deterministically", () => {
	const base = {
		needsYouShown: true,
		needsYouCount: 2,
		scrollTop: 120,
		scrollerTop: 40,
		sectionBottom: 64,
		stickyHeaderHeight: 24,
	};
	// Exactly flush with the bottom of the 24px sticky header band -> above fold.
	assert.equal(isNeedsYouAboveFold(base), true);
	// Scrolled completely past the viewport top -> above fold.
	assert.equal(isNeedsYouAboveFold({ ...base, sectionBottom: -50 }), true);
	// Still peeking 1px below the sticky header band -> still visible.
	assert.equal(isNeedsYouAboveFold({ ...base, sectionBottom: 65 }), false);
	// Sitting below the viewport (e.g. under long expanded Agents/Teams) -> NOT above fold.
	assert.equal(isNeedsYouAboveFold({ ...base, sectionBottom: 520 }), false);
	// At rest (scrollTop === 0) -> never shown (even with zeroed jsdom rects).
	assert.equal(
		isNeedsYouAboveFold({
			...base,
			scrollTop: 0,
			scrollerTop: 0,
			sectionBottom: 0,
		}),
		false,
	);
	// Hidden or empty Needs you -> never shown.
	assert.equal(isNeedsYouAboveFold({ ...base, needsYouShown: false }), false);
	assert.equal(isNeedsYouAboveFold({ ...base, needsYouCount: 0 }), false);
	// Non-finite geometry fails closed.
	assert.equal(isNeedsYouAboveFold({ ...base, scrollTop: Number.NaN }), false);
});

test("NeedsYouJumpPill renders a borderless floating pill with accent arrow and pluralized accessible name", () => {
	const one = renderToStaticMarkup(
		createElement(NeedsYouJumpPill, { count: 1, onClick: () => {} }),
	);
	assert.match(one, JUMP_ATTR_RE);
	assert.match(one, FLOATING_ATTR_RE);
	assert.match(one, JUMP_CLASS_RE);
	assert.match(one, SHADOW_OVERLAY_RE);
	assert.match(one, ARROW_UP_RE);
	assert.match(one, ARROW_FORCED_COLORS_RE);
	assert.doesNotMatch(one, BORDER_CLASS_RE);
	assert.doesNotMatch(
		one,
		PILL_TRANSITION_OVERRIDE_RE,
		"utility transition classes must not override .lo-needs-you-jump component transitions",
	);
	assert.ok(one.includes('aria-label="Scroll up to Needs you, 1 chat"'));
	assert.ok(one.includes(">Needs you</span>"));

	const many = renderToStaticMarkup(
		createElement(NeedsYouJumpPill, { count: 3, onClick: () => {} }),
	);
	assert.ok(many.includes('aria-label="Scroll up to Needs you, 3 chats"'));
});
